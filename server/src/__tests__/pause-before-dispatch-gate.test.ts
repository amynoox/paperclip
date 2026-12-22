import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentExecutionsHaveStopped } from "../services/agent-execution-stop.js";
import { markStopsBeforeDispatchGate, PRE_DISPATCH_CANCELLATION_KEY } from "../services/pre-dispatch-cancellation.js";

// STUDIO-0159: production, 11 Dec 2026. A pause cut the CTO's run 0bf34cf2 (codex_local) while it was still
// preparing, before the dispatch gate: cancelled with a startup cancellation, no execution cancellation, stage
// `preparing`, no process, never handed off. No marker could accept it, and the CTO stayed `pausing` until a Board
// gesture. The dispatch gate proves such a run never reached its adapter: the pause concludes at once.
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("pause of a run cut before the dispatch gate", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-before-dispatch-gate-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });

  async function seed(adapterType: string, run: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Dispatch gate", issuePrefix: `G${companyId.slice(0, 7)}` });
    const pausedAt = new Date(Date.now() - 5_000);
    const [agent] = await db.insert(agents).values({ companyId, name: "CTO", adapterType, status: "paused",
      lifecycleState: "pausing", pausedAt, adapterConfig: {} }).returning();
    const finishedAt = new Date();
    const [row] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, invocationSource: "automation", triggerDetail: "system", status: "cancelled",
      runtimeMode: "legacy", executionStage: "preparing", startedAt: new Date(finishedAt.getTime() - 2_000), finishedAt,
      errorCode: "cancelled",
      resultJson: { startupCancellation: { state: "requested", reason: "Agent paused", requestedAt: finishedAt.toISOString() } },
      runnerProfileJson: { adapterDispatch: { adapterType } },
      ...run,
    }).returning();
    return { companyId, agentId: agent.id, run: row };
  }
  const marker = async (runId: string) =>
    ((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]?.resultJson as Record<string, any> | null)
      ?.[PRE_DISPATCH_CANCELLATION_KEY];

  for (const adapterType of ["codex_local", "claude_local"]) {
    it(`concludes the pause at once for a ${adapterType} run cut while preparing`, async () => {
      const f = await seed(adapterType);
      // Without a pause, nothing is marked and the stop stays unproven, as before.
      expect(await agentExecutionsHaveStopped(db, [f.agentId])).toBe(false);
      expect(await marker(f.run.id)).toBeUndefined();
      expect(await agentExecutionsHaveStopped(db, [f.agentId], { pauseStop: true })).toBe(true);
      expect(await marker(f.run.id)).toMatchObject({ version: 1, providerWorkStarted: false, source: "stopped_before_process_launch" });
    });
  }

  it("accepts a released ssh lease without a failed cleanup, with no delay", async () => {
    const f = await seed("codex_local");
    await db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: f.run.id, provider: "ssh",
      providerLeaseId: `ssh://worker@mac-worker:22/w/${f.run.id}`, status: "released", cleanupStatus: "success",
      leasePolicy: "ephemeral", releasedAt: new Date(), metadata: { agentId: f.agentId, driver: "ssh" } });
    expect(await agentExecutionsHaveStopped(db, [f.agentId], { pauseStop: true })).toBe(true);
  });

  it("marks one run by its id (the stop path without adapter control)", async () => {
    const f = await seed("claude_local");
    expect(await markStopsBeforeDispatchGate(db, { runId: f.run.id })).toBe(1);
    expect(await markStopsBeforeDispatchGate(db, { runId: f.run.id })).toBe(0);
    expect(await agentExecutionsHaveStopped(db, [f.agentId])).toBe(true);
  });

  it("never marks a run that may have reached its adapter or left work elsewhere", async () => {
    const cases: Array<[string, (f: Awaited<ReturnType<typeof seed>>) => Promise<unknown>, Partial<typeof heartbeatRuns.$inferInsert>?]> = [
      ["handed off by the gate", async () => {}, { usageJson: { budgetDispatch: { handedOffAt: new Date().toISOString() } } }],
      ["stage dispatching", async () => {}, { executionStage: "dispatching" }],
      ["a recorded process", async () => {}, { processPid: 2_000_000_000 }],
      ["the Paperclip runner", async () => {}, { runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" } } }],
      ["a native runtime", async () => {}, { runtimeMode: "native" }],
      ["an execution-start event", f => db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: f.run.id,
        agentId: f.agentId, seq: 1, eventType: "adapter.invoke", stream: "system", level: "info", message: "adapter.invoke" })],
      ["another provider's lease", f => db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: f.run.id,
        provider: "daytona", providerLeaseId: `d-${f.run.id}`, status: "released", cleanupStatus: "success",
        leasePolicy: "ephemeral", releasedAt: new Date(), metadata: { agentId: f.agentId } })],
      ["an ssh lease with a failed cleanup", f => db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: f.run.id,
        provider: "ssh", providerLeaseId: `ssh://worker@mac-worker:22/w/${f.run.id}`, status: "released", cleanupStatus: "failed",
        leasePolicy: "ephemeral", releasedAt: new Date(), metadata: { agentId: f.agentId, driver: "ssh" } })],
    ];
    for (const [label, add, run] of cases) {
      const f = await seed("codex_local", run);
      await add(f);
      expect(await markStopsBeforeDispatchGate(db, { agentIds: [f.agentId] }), label).toBe(0);
      expect(await marker(f.run.id), label).toBeUndefined();
    }
    // A run still running is never marked, even in stage preparing.
    const live = await seed("codex_local", { status: "running", finishedAt: null });
    expect(await markStopsBeforeDispatchGate(db, { agentIds: [live.agentId] })).toBe(0);
    expect(await agentExecutionsHaveStopped(db, [live.agentId], { pauseStop: true })).toBe(false);
  });
});
