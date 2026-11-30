import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { activityLog, agents, agentWakeupRequests, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns,
  issueRecoveryActions, issueRelations, issues } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { configureAgentLifecycle, createAgentLifecycle } from "./agent-lifecycle.js";
import { createLifecycleDriver } from "./agent-lifecycle-driver.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { environmentService } from "./environments.js";
import { heartbeatService } from "./heartbeat.js";
import { PAUSE_CUT_WORK_CONTINUED, PAUSE_CUT_WORK_KEPT, PAUSE_CUT_WORK_NOT_CONTINUED, PAUSE_CUT_WORK_REQUEST_FILED,
  continueRunsCutByPause, pauseLiftedOf } from "./pause-resume-continuation.js";

/** Written as text, so that these cases also run, and fail on their behaviour, against a server without the entry. */
const PAUSE_CUT_HOLD_SETTLED = "agent.pause_cut_hold_settled";
const PAUSE_CUT_WORK_UNBLOCKED = "agent.pause_cut_work_unblocked";

// STUDIO-0118: production, 29 Nov 2026. A Board pause for a deploy cut a run of the Game Tester on TR-3243 (cancelled
// `agent_paused`); its hold (legacy_execution_requires_reconciliation) stayed on the task. At the resume the task was
// blocked for another reason, so the continuation refused it (task_blocked) and left the hold. Two hours later the
// task's blocker was done: its dependency wake was skipped (`execution_reconciliation_required`) and the task stayed
// blocked for hours, with another role waiting on it. The resume now settles the cut run's own hold when the server
// proves the stop, whatever else keeps the task, without touching the task's status.
describe("the hold of a run a pause cut, when the role resumes and nothing continues the run", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let work: ReturnType<typeof configureAgentLifecycle>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("pause-cut-hold-settlement-");
    db = createDb(temporary.connectionString);
    work = configureAgentLifecycle(db, createLifecycleDriver(db, {} as never));
  });
  afterAll(async () => { await work?.stop(); await temporary?.cleanup(); });

  const GONE_PID = 2_000_000_000;
  const HOUR = 3600_000;
  const PERSON = { userId: "board", source: "local_implicit" };
  const TRACES = [PAUSE_CUT_WORK_CONTINUED, PAUSE_CUT_WORK_KEPT, PAUSE_CUT_WORK_NOT_CONTINUED, PAUSE_CUT_WORK_REQUEST_FILED,
    PAUSE_CUT_WORK_UNBLOCKED, PAUSE_CUT_HOLD_SETTLED];
  const pauseStop = (at: Date) => ({
    cancellation: { reason: "Cancelled due to agent pause", source: "control_plane", expected: true,
      initiator: { type: "system" }, recordedAt: at.toISOString() },
    pauseStop: { holds: ["manual"], companyPauseReason: null }, stopReason: "paused" });
  type Options = {
    taskStatus?: string;
    /** The hold as the resume finds it: still open (automatic recovery waits while the role is paused, STUDIO-0076),
     * or already settled by automatic recovery with its replay blocked. */
    hold?: "open" | "settled";
    /** The hold's settlement blocked the task itself (STUDIO-0107's receipt). */
    ownBlockReceipt?: boolean;
    leaseNotReleased?: boolean;
    /** An unresolved blocker on the task. */
    dependency?: boolean;
  };
  const state = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!;

  /** A role paused through the lifecycle fourteen hours ago; on its task, the run the pause cut and its hold. */
  async function fixture(options: Options = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), cutRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Hold settlement", issuePrefix: `H${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Game Tester", role: "engineer",
      adapterType: "claude_local", status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await createAgentLifecycle(db).pauseAgent(agentId);
    await work.process(agentId);
    expect((await state(agentId)).lifecycleState).toBe("paused");
    await db.update(agents).set({ pausedAt: new Date(Date.now() - 14 * HOUR) }).where(eq(agents.id, agentId));
    const finishedAt = new Date(Date.now() - 13 * HOUR);
    await db.insert(issues).values({ id: issueId, companyId, title: "Cut by a pause", status: options.taskStatus ?? "in_progress",
      assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: cutRunId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
      status: "cancelled", runtimeMode: "legacy", executionStage: "settled", errorCode: "agent_paused",
      error: "Cancelled due to agent pause", contextSnapshot: { issueId }, startedAt: new Date(finishedAt.getTime() - 356_000),
      finishedAt, processPid: GONE_PID, resultJson: pauseStop(finishedAt) });
    let blockerId: string | null = null;
    if (options.dependency) {
      blockerId = randomUUID();
      await db.insert(issues).values({ id: blockerId, companyId, title: "Blocker", status: "todo" });
      await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: issueId, type: "blocks" });
    }
    const [current] = await db.select().from(issues).where(eq(issues.id, issueId));
    const settled = (options.hold ?? "settled") === "settled";
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${cutRunId}`,
      status: settled ? "resolved" : "active", outcome: settled ? "blocked" : null, ownerType: "board", returnOwnerAgentId: agentId,
      nextAction: "Automatic recovery stopped. Recorded work is preserved; actions with unverified outcomes will not be repeated.",
      evidence: { runId: cutRunId,
        ...(options.ownBlockReceipt ? { legacyCancellationBlock: { runId: cutRunId, statusVersion: current!.statusVersion,
          previousStatus: "in_progress" } } : {}),
        ...(settled ? { automaticRecovery: { policy: "preserve_without_replay_v1", runId: cutRunId, replay: "blocked",
          actionOutcome: "unknown" } } : {}) } }).returning();
    const environment = await environmentService(db).ensureLocalEnvironment(companyId);
    await db.insert(environmentLeases).values({ companyId, environmentId: environment.id, heartbeatRunId: cutRunId, issueId,
      provider: "local", status: options.leaseNotReleased ? "active" : "expired", leasePolicy: "ephemeral",
      releasedAt: options.leaseNotReleased ? null : new Date(finishedAt.getTime() + 70_000), metadata: { agentId, driver: "local" } });
    await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId: cutRunId, seq: 1,
      eventType: "native.process_identity_recorded", stream: "system", level: "info", message: "identity" });
    // The agent is busy elsewhere: an admitted run stays queued instead of launching a provider.
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" });
    expect(await getExecutionBlocker(db, companyId, issueId)).toMatchObject({ recoveryActionId: hold!.id, runId: cutRunId });
    return { companyId, agentId, issueId, blockerId, cut: { id: cutRunId }, hold: hold!, statusVersion: current!.statusVersion };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function roleResumes(f: Fixture, by: { userId: string; source: string } | null = PERSON) {
    await createAgentLifecycle(db).resumeAgent(f.agentId, "user", by ?? undefined);
    await work.process(f.agentId);
    expect((await state(f.agentId)).lifecycleState).toBe("ready");
  }
  const task = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const holdRow = async (f: Fixture) => (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.hold.id)))[0]!;
  const traces = (f: Fixture) => db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
    eq(activityLog.entityType, "issue"), eq(activityLog.entityId, f.issueId), inArray(activityLog.action, TRACES)))
    .orderBy(asc(activityLog.createdAt));
  const traceList = async (f: Fixture) => (await traces(f)).map(entry => entry.details?.reason ? `${entry.action}:${entry.details.reason}` : entry.action);
  const continuations = async (f: Fixture) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
    .filter(run => run.contextSnapshot?.previousRunId === f.cut.id);
  const retries = async (f: Fixture) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))
    .filter(wake => wake.payload?.issueId === f.issueId && wake.idempotencyKey?.startsWith("task-retry:pause-resume:"));
  const SETTLED = `${PAUSE_CUT_HOLD_SETTLED}:pause_stop_proven_at_resume`;

  /** The hold is settled as the Board's reconciliation of a blocked task settles it; nothing was filed nor started. */
  async function expectSettled(f: Fixture, refusal: string) {
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect(await traceList(f)).toEqual([SETTLED, `${PAUSE_CUT_WORK_NOT_CONTINUED}:${refusal}`]);
    const [settled] = await traces(f);
    const readyOperationId = pauseLiftedOf((await state(f.agentId)).lifecycleOperation)?.readyOperationId;
    expect(readyOperationId).toEqual(expect.any(String));
    expect(settled).toMatchObject({ actorType: "system", actorId: "pause-resume", agentId: f.agentId,
      details: { interruptedRunId: f.cut.id, readyOperationId, recoveryActionId: f.hold.id } });
    expect(await holdRow(f)).toMatchObject({ status: "resolved", outcome: "restored", evidence: {
      runId: f.cut.id, continuationDelivery: "not_requested",
      executionReconciliation: { runId: f.cut.id, providerStopped: true, actorId: "pause-resume" } } });
    expect((await holdRow(f)).evidence).not.toHaveProperty("automaticRecovery");
    expect(await continuations(f)).toHaveLength(0);
    expect(await retries(f)).toHaveLength(0);
  }
  /** The hold still holds the task, and no settlement was recorded. */
  async function expectHoldKept(f: Fixture) {
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: f.hold.id, runId: f.cut.id });
    expect(await traceList(f)).not.toContain(SETTLED);
    expect((await holdRow(f)).evidence).not.toHaveProperty("executionReconciliation");
  }

  it.each(["settled", "open"] as const)(
    "a task blocked for another reason, its hold %s: the hold is settled, the task stays blocked and is refused as before",
    async hold => {
      const f = await fixture({ taskStatus: "blocked", hold });
      await roleResumes(f);
      expect(await task(f)).toMatchObject({ status: "blocked", statusVersion: f.statusVersion });
      await expectSettled(f, "task_blocked");
    });

  it("a task with an unresolved blocker: the hold is settled, the task keeps its status", async () => {
    const f = await fixture({ taskStatus: "todo", dependency: true });
    await roleResumes(f);
    expect(await task(f)).toMatchObject({ status: "todo", statusVersion: f.statusVersion });
    await expectSettled(f, "blocked_by_dependency");
  });

  it("a resume no person asked for: the hold is settled all the same, and nothing is filed in anyone's name", async () => {
    const f = await fixture({ taskStatus: "blocked" });
    await roleResumes(f, null);
    expect((await task(f)).status).toBe("blocked");
    await expectSettled(f, "resumed_without_a_person");
    expect((await traces(f))[0]!.details).not.toHaveProperty("resumedByUserId");
  });

  it("the stop not proven (the cut run's environment is not released): the hold stays, the refusals are unchanged", async () => {
    const otherBlock = await fixture({ taskStatus: "blocked", leaseNotReleased: true });
    await roleResumes(otherBlock);
    await expectHoldKept(otherBlock);
    expect(await traceList(otherBlock)).toEqual([`${PAUSE_CUT_WORK_NOT_CONTINUED}:task_blocked`]);

    // STUDIO-0107's own block: the same refusal as before, naming what is missing.
    const ownBlock = await fixture({ taskStatus: "blocked", ownBlockReceipt: true, leaseNotReleased: true });
    await roleResumes(ownBlock);
    await expectHoldKept(ownBlock);
    expect((await task(ownBlock)).status).toBe("blocked");
    expect(await traceList(ownBlock)).toEqual([`${PAUSE_CUT_WORK_NOT_CONTINUED}:task_blocked_stop_not_proven`]);
    expect((await traces(ownBlock))[0]!.details).toMatchObject({ recoveryActionId: ownBlock.hold.id,
      stopProof: expect.stringContaining("environment") });
  });

  it("the task's blocker then done: its dependency wake is no longer skipped for the reconciliation", async () => {
    const f = await fixture({ taskStatus: "blocked", dependency: true });
    await roleResumes(f);
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.blockerId!));
    // The person the task's runs answer to, as on a task a person created.
    await db.update(issues).set({ responsibleUserId: PERSON.userId }).where(eq(issues.id, f.issueId));
    await heartbeatService(db).wakeup(f.agentId, { source: "automation", triggerDetail: "system",
      reason: "issue_blockers_resolved", requestedByActorType: "system", requestedByActorId: null,
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId, wakeReason: "issue_blockers_resolved" } });
    const wakes = (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))
      .filter(wake => wake.payload?.issueId === f.issueId);
    expect(wakes.filter(wake => wake.reason === "execution_reconciliation_required")).toEqual([]);
    const started = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
      .filter(run => run.contextSnapshot?.issueId === f.issueId && run.id !== f.cut.id);
    expect(started).toMatchObject([{ agentId: f.agentId, status: "queued",
      contextSnapshot: { wakeReason: "issue_blockers_resolved" } }]);
    expect(await traceList(f)).toEqual([SETTLED, `${PAUSE_CUT_WORK_NOT_CONTINUED}:task_blocked`]);
  });

  it("a dependency wake kept behind the hold does not keep it: the hold is settled, the wake left for the sweep", async () => {
    // As the queue keeps it: a system issue_blockers_resolved wake that hit the hold, waiting for its settlement.
    const keptBehind = async (f: Fixture, reason: string) => (await db.insert(agentWakeupRequests).values({
      companyId: f.companyId, agentId: f.agentId, source: "automation", triggerDetail: "system", reason,
      requestedByActorType: "system", status: "deferred_issue_execution",
      payload: { issueId: f.issueId, executionWait: { recoveryActionId: f.hold.id, reason: "execution_recovery",
        cause: "legacy_execution_requires_reconciliation" } } }).returning())[0]!;
    const f = await fixture({ taskStatus: "blocked" });
    const wake = await keptBehind(f, "issue_blockers_resolved");
    await roleResumes(f);
    await expectSettled(f, "task_blocked");
    const [after] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
    // Left for the sweep: the same kept wake, at most made due at once by the hold's release (work-intent-outbox.ts).
    const { updatedAt, ...kept } = wake;
    expect(after).toMatchObject({ ...kept, status: "deferred_issue_execution", runId: null });
    expect(after!.updatedAt.getTime()).toBeLessThanOrEqual(updatedAt.getTime());

    // Any other kind of wake kept behind the hold still keeps it, as before: its own path settles it.
    const other = await fixture({ taskStatus: "blocked" });
    await keptBehind(other, "issue_commented");
    await roleResumes(other);
    await expectHoldKept(other);
    expect(await traceList(other)).toEqual([`${PAUSE_CUT_WORK_NOT_CONTINUED}:task_blocked`]);
  });

  it("once: the ready hook called again, then another evaluation, settle nothing more", async () => {
    const f = await fixture({ taskStatus: "blocked" });
    await roleResumes(f);
    await expectSettled(f, "task_blocked");
    const settledAt = (await holdRow(f)).updatedAt;
    await createLifecycleDriver(db, {} as never).onReady!(await state(f.agentId) as never);
    await continueRunsCutByPause(db, { companyId: f.companyId, agentId: f.agentId, readyOperationId: randomUUID(),
      pausedAt: new Date(Date.now() - 14 * HOUR), requestedBy: PERSON, resumeTaskRetry: async () => undefined });
    expect((await traceList(f)).filter(entry => entry === SETTLED)).toHaveLength(1);
    expect((await holdRow(f)).updatedAt).toEqual(settledAt);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect(await continuations(f)).toHaveLength(0);
    expect(await retries(f)).toHaveLength(0);
  });
});
