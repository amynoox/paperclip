import { randomUUID } from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryService } from "../services/recovery/service.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const ADAPTER = "pause_cut_counting";

// STUDIO-0184: two recovery authorities look at a run a pause cut before its engine did any work: the stranded-issue
// recovery schedules its bounded retry, the assigned-work sweep wakes the assignee on the same cut. Whichever writes
// first, the task gets one successor, not two paid runs.
(support.supported ? describe : describe.skip)("a run cut by a pause has one successor", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const engines: string[] = [];
  let gate: Promise<void> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-pause-cut-successor-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    await db.insert(authUsers).values({ id: "board-user", name: "Board", email: "board@example.test", emailVerified: true,
      createdAt: new Date(), updatedAt: new Date() });
    registerServerAdapter({
      type: ADAPTER,
      execute: async (input) => {
        engines.push(input.runId);
        await gate;
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType: ADAPTER, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 90_000);
  afterAll(async () => {
    if (db && heartbeat) await drainHeartbeatRunsToQuiescence(db, heartbeat);
    unregisterServerAdapter(ADAPTER);
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seed(errorCode: string) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), cutRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Pause cut", issuePrefix: `P${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "board-user", requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Role", role: "engineer", adapterType: ADAPTER, status: "idle",
      adapterConfig: {}, permissions: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 3 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Cut task", status: "in_progress", assigneeAgentId: agentId });
    const finishedAt = new Date(Date.now() - 115_000), startedAt = new Date(finishedAt.getTime() - 24_000);
    await db.insert(heartbeatRuns).values({ id: cutRunId, companyId, agentId, invocationSource: "automation", status: "cancelled",
      errorCode, error: "Agent lifecycle stop requested", contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      startedAt, createdAt: startedAt, finishedAt,
      resultJson: { stopReason: "paused", pauseStop: { holds: ["manual"], companyPauseReason: null },
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    return { companyId, agentId, issueId, cutRunId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  /** The wake the assigned-work sweep sends for a task with no live path (recovery/assigned-work-sweep.ts). */
  const sweepWake = (f: Fixture) => heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system",
    reason: "issue_continuation_needed", payload: { issueId: f.issueId, mutation: "assigned_work_invariant" },
    requestedByActorType: "system", requestedByActorId: null,
    contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_continuation_needed",
      source: "issue.assigned_work_invariant", assignedWorkViolation: "no_live_path", previousRunId: f.cutRunId } });
  const personComment = (f: Fixture) => heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system",
    reason: "issue_commented", payload: { issueId: f.issueId, mutation: "comment" }, requestedByActorType: "user",
    requestedByActorId: "board-user", contextSnapshot: { issueId: f.issueId, taskId: f.issueId, source: "issue.comment" } });
  /** The stranded-issue recovery's pass; `before` runs just before it writes its retry. */
  const strandedPass = async (f: Fixture, before?: () => Promise<unknown>) => {
    let reached = false;
    const recovery = recoveryService(db, {
      enqueueWakeup: heartbeat.wakeup,
      scheduleRecoveryRetry: async (runId: string) => {
        reached = true;
        await before?.();
        const result = await heartbeat.scheduleBoundedRetry(runId);
        return result.outcome === "scheduled" ? result.run : null;
      },
    } as Parameters<typeof recoveryService>[1]);
    await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });
    expect(reached).toBe(true);
  };
  const successors = (f: Fixture) => db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, f.companyId), ne(heartbeatRuns.id, f.cutRunId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${f.issueId}`));
  const makeDue = async () => {
    await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 120_000));
    await heartbeat.resumeQueuedRuns();
    // A loaded machine can take longer than the settling time to reach the first engine.
    const deadline = Date.now() + 30_000;
    while (engines.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    // Time for a second engine to start, if there is one.
    await new Promise(resolve => setTimeout(resolve, 2_000));
  };

  const orders: Array<[string, (f: Fixture) => Promise<unknown>]> = [
    ["the sweep's wake first, then the retry", f => strandedPass(f, () => sweepWake(f))],
    ["the retry first, then the sweep's wake", async f => { await strandedPass(f); await sweepWake(f); }],
    ["the retry first, then a person's comment", async f => { await strandedPass(f); await personComment(f); }],
  ];
  for (const errorCode of ["cancelled", "agent_paused"]) {
    for (const [name, act] of orders) {
      it(`${errorCode}: ${name}`, async () => {
        engines.length = 0;
        let release!: () => void;
        gate = new Promise(resolve => { release = resolve; });
        const f = await seed(errorCode);
        try {
          await act(f);
          await makeDue();
          // The first engine still holds: a second successor would start beside it or wait behind it.
          const found = await successors(f);
          expect(found).toEqual([{ id: expect.any(String), status: "running" }]);
          expect(engines).toEqual([found[0]!.id]);
        } finally {
          // Closed before its engine returns: an open task would be continued, and the next case would see that run.
          await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issueId));
          await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
          release();
          gate = null;
          await heartbeat.drainActiveRunExecutions();
        }
      }, 60_000);
    }
  }
});
