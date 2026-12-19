import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { activityLog, agents, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions,
  issues } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { agentExecutionsHaveStopped } from "./agent-execution-stop.js";
import { environmentService } from "./environments.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import * as legacyRecovery from "./legacy-execution-recovery.js";
import { legacyExecutionNeedsReconciliation } from "./legacy-execution-recovery.js";
import { markCancelledBeforeProcessLaunch, preDispatchCancellationResult } from "./pre-dispatch-cancellation.js";
import { isAcknowledgedLegacyUserStop } from "./run-cancellation.js";

/** Read from the module, so that these cases also run, and fail on their behaviour, against a server without it. */
type Settle = (db: unknown, scope?: { runIds?: string[]; agentIds?: string[] }) => Promise<number>;
const settleHolds: Settle = async (db, scope) => {
  const settle = (legacyRecovery as unknown as { settlePreDispatchCancellationHolds?: Settle }).settlePreDispatchCancellationHolds;
  return settle ? settle(db, scope) : 0;
};

// STUDIO-0158: production, 10 Dec 2026 at 22:25 UTC. A pause of the roles cancelled two legacy runs before their
// engine started (* Dev Unity on TR-6138, * Game Tester on TR-6135). Each run's terminalization had already made a
// legacy hold (legacy_execution_requires_reconciliation); the pause then proved and recorded the stop before any
// process launch (preDispatchCancellation, STUDIO-0053), but the classifier never read that marker and nothing
// settled the hold. The continuations ran and succeeded; both holds stayed until the Board reconciled each run by
// hand on 11 Dec. The marker now means no reconciliation, and the hold made before it is settled with it.
describe("the legacy hold of a run stopped before its process launch", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("pre-dispatch-cancellation-hold-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  const MINUTE = 60_000;
  type Options = {
    /** The automatic disposition closed the hold with replay blocked and blocked the task (its own receipt). */
    blockedByDisposition?: boolean;
    marked?: boolean;
    runResult?: Record<string, unknown>;
    holdEvidence?: Record<string, unknown>;
    leaseNotReleased?: boolean;
    executionStarted?: boolean;
  };

  /**
   * A role paused ten minutes ago; on its task, the run the pause cancelled while it was still preparing (legacy, no
   * process, no session, a stop request, one local lease released), and the legacy hold its terminalization made.
   */
  async function fixture(options: Options = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stopped before launch", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "* Dev Unity", role: "engineer", adapterType: "claude_local",
      status: "paused", adapterConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Cut before its engine started", status: "in_progress",
      assigneeAgentId: agentId });
    const finishedAt = new Date(Date.now() - 10 * MINUTE);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
      status: "cancelled", runtimeMode: "legacy", executionStage: "settled", errorCode: "agent_paused",
      contextSnapshot: { issueId }, startedAt: new Date(finishedAt.getTime() - 4_000), finishedAt,
      resultJson: {
        stopReason: "paused",
        executionCancellation: { state: "requested", requestedAt: finishedAt.toISOString() },
        ...(options.marked ? preDispatchCancellationResult("stopped_before_process_launch", finishedAt) : {}),
        ...options.runResult,
      } });
    let statusVersion: number | undefined;
    if (options.blockedByDisposition) {
      const [blocked] = await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId)).returning();
      statusVersion = blocked!.statusVersion;
    }
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", cause: legacyRecovery.LEGACY_RECOVERY_CAUSE, fingerprint: `legacy-execution:${runId}`,
      status: options.blockedByDisposition ? "resolved" : "active", outcome: options.blockedByDisposition ? "blocked" : null,
      ownerType: "board", returnOwnerAgentId: agentId, nextAction: "Reconcile the legacy execution.",
      evidence: { runId, originalFailureCode: "agent_paused",
        ...(options.blockedByDisposition ? {
          legacyCancellationBlock: { runId, statusVersion, previousStatus: "in_progress" },
          automaticRecovery: { policy: "preserve_without_replay_v1", runId, replay: "blocked", actionOutcome: "unknown" },
        } : {}),
        ...options.holdEvidence } }).returning();
    const environment = await environmentService(db).ensureLocalEnvironment(companyId);
    await db.insert(environmentLeases).values({ companyId, environmentId: environment.id, heartbeatRunId: runId, issueId,
      provider: "local", status: options.leaseNotReleased ? "active" : "expired", leasePolicy: "ephemeral",
      releasedAt: options.leaseNotReleased ? null : new Date(finishedAt.getTime() + 1_000), metadata: { agentId, driver: "local" } });
    if (options.executionStarted) {
      await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId, seq: 1,
        eventType: "adapter.invoke", stream: "system", level: "info", message: "adapter invoked" });
    }
    return { companyId, agentId, issueId, runId, hold: hold! };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const run = async (f: Fixture) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0]!;
  const hold = async (f: Fixture) => (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.hold.id)))[0]!;
  const task = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const settledTraces = (f: Fixture) => db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
    eq(activityLog.entityId, f.issueId), eq(activityLog.action, "issue.recovery_action_resolved")));
  async function expectSettled(f: Fixture) {
    expect(await hold(f)).toMatchObject({ status: "resolved", outcome: "false_positive" });
    expect((await hold(f)).evidence.executionReconciliation).toBeUndefined();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect((await settledTraces(f)).map(entry => entry.details?.reason)).toEqual(["legacy_stopped_before_process_launch"]);
  }
  async function expectHeld(f: Fixture, status = "active") {
    expect((await hold(f)).status).toBe(status);
    expect(await settledTraces(f)).toHaveLength(0);
  }

  it("classes a run marked as stopped before its process launch as needing no reconciliation", async () => {
    const f = await fixture();
    // The production run, before the marker: the classifier asks for the Board's reconciliation.
    expect(legacyExecutionNeedsReconciliation(await run(f))).toBe(true);
    expect(await markCancelledBeforeProcessLaunch(db, f.runId)).toBe(true);
    expect(legacyExecutionNeedsReconciliation(await run(f))).toBe(false);
    // Files left to recover keep the Board's path, marker or not.
    const unsafe = await fixture({ marked: true, runResult: { workspaceRestoreFailure: "restore_unsafe_archive" } });
    expect(legacyExecutionNeedsReconciliation(await run(unsafe))).toBe(true);
  });

  it("settles the hold when the pause records the stop: the case of 10 Dec 2026", async () => {
    const f = await fixture();
    await expectHeld(f);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: f.hold.id, runId: f.runId });
    // The pause's stop proof writes the marker for the run that settled without a process, and settles its hold.
    await agentExecutionsHaveStopped(db, [f.agentId], { pauseStop: true });
    expect((await run(f)).resultJson?.preDispatchCancellation).toMatchObject({ version: 1, providerWorkStarted: false });
    await expectSettled(f);
    expect((await task(f)).status).toBe("in_progress");
  });

  it("settles the hold when the stop path writes the marker, and gives the task the status its own block took", async () => {
    const f = await fixture({ blockedByDisposition: true });
    expect((await task(f)).status).toBe("blocked");
    expect(await markCancelledBeforeProcessLaunch(db, f.runId)).toBe(true);
    expect(await settleHolds(db, { runIds: [f.runId] })).toBe(1);
    await expectSettled(f);
    expect((await hold(f)).evidence.automaticRecovery).toMatchObject({ replay: "allowed" });
    expect((await task(f)).status).toBe("in_progress");
    // Once only.
    expect(await settleHolds(db, { runIds: [f.runId] })).toBe(0);
    expect(await settledTraces(f)).toHaveLength(1);
  });

  it("settles the hold of a user's own Stop as the official preparation settlement does: confirmed, no recovery notice", async () => {
    const f = await fixture({ marked: true, blockedByDisposition: true, runResult: {
      cancellation: { source: "operator", expected: true, initiator: { type: "user", id: "board-user" },
        reason: "Stopped from the task page", recordedAt: new Date(Date.now() - 10 * MINUTE).toISOString() },
    } });
    expect(isAcknowledgedLegacyUserStop(await run(f))).toBe(false);
    expect(await settleHolds(db, { runIds: [f.runId] })).toBe(1);
    await expectSettled(f);
    expect((await hold(f)).evidence.automaticRecovery).toBeUndefined();
    expect((await run(f)).resultJson?.executionCancellation).toMatchObject({ state: "acknowledged", proof: "preparation_settled" });
    expect(isAcknowledgedLegacyUserStop(await run(f))).toBe(true);
    expect((await task(f)).status).toBe("in_progress");
  });

  it("settles at start the holds left on runs marked before this fix, and only those", async () => {
    const left = await fixture({ marked: true });
    const unmarked = await fixture();
    const reconciled = await fixture({ marked: true, holdEvidence: { executionReconciliation: { decision: "no_side_effects" } } });
    const repair = await fixture({ marked: true, holdEvidence: { workspaceRestoreFailure: { reason: "unsafe" } } });
    const leaseHeld = await fixture({ marked: true, leaseNotReleased: true });
    const executed = await fixture({ marked: true, executionStarted: true });
    expect(await settleHolds(db)).toBeGreaterThanOrEqual(1);
    await expectSettled(left);
    for (const f of [unmarked, reconciled, repair, leaseHeld, executed]) await expectHeld(f);
    // Nothing left to do at the next start.
    expect(await settleHolds(db, { runIds: [left.runId] })).toBe(0);
  });

  it("keeps the hold of another agent's run when the pause proof settles one role", async () => {
    const paused = await fixture({ marked: true });
    const other = await fixture({ marked: true });
    expect(await settleHolds(db, { agentIds: [paused.agentId] })).toBe(1);
    await expectSettled(paused);
    await expectHeld(other);
  });
});
