import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { LEGACY_SETTLEMENT_LOCK_ATTEMPTS, terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";

// STUDIO-0160: production, 12 Dec 2026. The CTO's run on TR-6222 had done its work, but its final write waited on
// the task row, locked by the checkout of a Dev Unity run on the same task. The settlement's lock_timeout of 1 s
// refused the lock (SQLSTATE 55P03), the run was recorded failed and its role went to error. The settlement now
// tries the whole transaction again; a holder that never lets go still fails it, within a bound.
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("settlement of a legacy run behind a held task row", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  /** The holder's own client, as the concurrent checkout is another connection of the server. */
  let other: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-legacy-settlement-lock-");
    db = createDb(database.connectionString);
    other = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });

  async function seed() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Settlement lock", issuePrefix: `L${companyId.slice(0, 7)}` });
    const [agent] = await db.insert(agents).values({ companyId, name: "CTO", adapterType: "codex_local", adapterConfig: {} }).returning();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Held task", status: "in_progress", assigneeAgentId: agent.id });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, invocationSource: "automation", triggerDetail: "system", status: "running",
      runtimeMode: "legacy", startedAt: new Date(Date.now() - 60_000), issueId,
      contextSnapshot: { issueId },
    }).returning();
    await db.update(issues).set({ executionRunId: run.id, checkoutRunId: run.id }).where(eq(issues.id, issueId));
    return { issueId, run };
  }

  /** Holds the task row from another connection, as a concurrent checkout does, for `holdMs`. Resolves once the
   * row is locked, with the end of the hold (wrapped, so that awaiting the hold does not wait for its end). */
  async function holdTaskRow(issueId: string, holdMs: number) {
    let locked!: () => void;
    const acquired = new Promise<void>(resolve => { locked = resolve; });
    const released = other.transaction(async tx => {
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("update");
      locked();
      await new Promise(resolve => setTimeout(resolve, holdMs));
    });
    await acquired;
    return { released };
  }

  const runStatus = async (runId: string) =>
    (await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]?.status;

  it("records the finished run once the task row is released past the lock timeout", async () => {
    const { issueId, run } = await seed();
    const holder = await holdTaskRow(issueId, 1_800);
    const started = Date.now();
    const settled = await terminalizeLegacyExecution({ db, run, status: "succeeded", fromStatuses: ["running"],
      patch: { finishedAt: new Date() }, reconcileIfNeeded: true });
    const waited = Date.now() - started;
    await holder.released;
    expect(waited).toBeGreaterThanOrEqual(1_500);
    expect(settled?.status).toBe("succeeded");
    expect(await runStatus(run.id)).toBe("succeeded");
  }, 30_000);

  it("retries inside the caller's transaction, which stays usable, as the run status write does", async () => {
    const { issueId, run } = await seed();
    const holder = await holdTaskRow(issueId, 1_500);
    const settled = await db.transaction(async outer => {
      const row = await terminalizeLegacyExecution({ db: outer as unknown as Db, run, status: "succeeded",
        fromStatuses: ["running"], reconcileIfNeeded: true });
      const [again] = await outer.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
      return { row, again };
    });
    await holder.released;
    expect(settled.row?.status).toBe("succeeded");
    expect(settled.again?.status).toBe("succeeded");
    expect(await runStatus(run.id)).toBe("succeeded");
  }, 30_000);

  it("still fails, within a bound, when the holder never lets go", async () => {
    const { issueId, run } = await seed();
    const holder = await holdTaskRow(issueId, 15_000);
    const started = Date.now();
    const failure = await terminalizeLegacyExecution({ db, run, status: "succeeded", fromStatuses: ["running"],
      reconcileIfNeeded: true }).then(() => null, (error: unknown) => error as { code?: string; cause?: { code?: string } });
    const waited = Date.now() - started;
    await holder.released;
    expect(failure?.cause?.code ?? failure?.code).toBe("55P03");
    expect(waited).toBeGreaterThanOrEqual(LEGACY_SETTLEMENT_LOCK_ATTEMPTS * 1_000);
    expect(waited).toBeLessThan(14_000);
    expect(await runStatus(run.id)).toBe("running");
  }, 40_000);
});
