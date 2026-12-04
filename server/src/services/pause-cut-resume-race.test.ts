import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import os from "node:os";
import { and, asc, eq, inArray } from "drizzle-orm";
import { activityLog, agents, agentWakeupRequests, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns,
  issueRecoveryActions, issueRelations, issues } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { configureAgentLifecycle, createAgentLifecycle } from "./agent-lifecycle.js";
import { createLifecycleDriver } from "./agent-lifecycle-driver.js";
import { currentProcessSpaceHash } from "./controller-process-identity.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { environmentService } from "./environments.js";
import { settleUnrecoverableExecutions } from "./execution-recovery-resolution.js";
import { legacyExecutionNeedsReconciliationWithEvidence, legacyReconciliationRunFields, terminalizeLegacyExecution }
  from "./legacy-execution-recovery.js";
import { latestAgentWorkRunOnTask } from "./latest-agent-run.js";
import { PAUSE_CUT_WORK_CONTINUED, PAUSE_CUT_WORK_KEPT, PAUSE_CUT_WORK_NOT_CONTINUED, PAUSE_CUT_WORK_REQUEST_FILED }
  from "./pause-resume-continuation.js";

/** Written as text, so that these cases also run, and fail on their behaviour, against a server without the entry. */
const PAUSE_CUT_WORK_UNBLOCKED = "agent.pause_cut_work_unblocked";
const PAUSE_CUT_HOLD_SETTLED = "agent.pause_cut_hold_settled";

// STUDIO-0135: production, 3 Dec 2026. A pause of all roles cut three runs of the Feedback Manager; during the pause
// their tasks stayed `in_progress` under the cut runs' holds (STUDIO-0076). The resume at 01:27:03 UTC restarted
// TR-4958 and TR-5111; TR-4854 was `blocked` at 01:28 with its hold `legacy_execution_requires_reconciliation`
// (its blocker TR-4893 was done), and restarted only once moved to `todo` by hand at 01:31. Same on 2 Dec for TR-4376.
// The settlement of unrecoverable executions passed between the role's readiness and the moment the resume looked
// at the task: it blocked it, and the resume then refused the blocked task for good on the Board's stop proof.
// Each case pauses and resumes the role through the real lifecycle; the settlement passes at the start of the
// ready hook, where the server's own settlement work can pass.
describe("a task whose run a pause cut, when the settlement passes before the resume reaches it", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let work: ReturnType<typeof configureAgentLifecycle>;
  /** When the settlement passes, at the start of the ready hook; null: it does not pass there. */
  let settlementAt: (() => Date) | null = null;
  const programs: ChildProcess[] = [];
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("pause-cut-resume-race-");
    db = createDb(temporary.connectionString);
    const driver = createLifecycleDriver(db, {} as never);
    work = configureAgentLifecycle(db, { ...driver, async onReady(agent) {
      if (settlementAt) await settleUnrecoverableExecutions(db, settlementAt());
      await driver.onReady!(agent);
    } });
  });
  afterAll(async () => {
    for (const program of programs) program.kill("SIGKILL");
    await work?.stop(); await temporary?.cleanup();
  });

  const HOUR = 3600_000;
  const PERSON = { userId: "board", source: "local_implicit" };
  const TRACES = [PAUSE_CUT_WORK_CONTINUED, PAUSE_CUT_WORK_KEPT, PAUSE_CUT_WORK_NOT_CONTINUED, PAUSE_CUT_WORK_REQUEST_FILED,
    PAUSE_CUT_WORK_UNBLOCKED, PAUSE_CUT_HOLD_SETTLED];
  const pauseStop = (at: Date) => ({
    cancellation: { reason: "Cancelled due to agent pause", source: "control_plane", expected: true,
      initiator: { type: "system" }, recordedAt: at.toISOString() },
    pauseStop: { holds: ["manual"], companyPauseReason: null }, stopReason: "paused" });
  const state = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!;

  /**
   * A role paused through the lifecycle eight hours ago. On its task, `in_progress`, the run the pause cut seven
   * hours ago (legacy, cancelled `agent_paused`, one local lease released) and its hold, still open as automatic
   * recovery leaves it while the role is paused. The process number the run recorded is now used by another program,
   * born later than the recorded engine (the numbers wrapped).
   */
  async function fixture(options: { taskStatus?: string; held?: boolean } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), cutRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Resume race", issuePrefix: `Q${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Feedback Manager", role: "engineer",
      adapterType: "claude_local", status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await createAgentLifecycle(db).pauseAgent(agentId);
    await work.process(agentId);
    expect((await state(agentId)).lifecycleState).toBe("paused");
    await db.update(agents).set({ pausedAt: new Date(Date.now() - 8 * HOUR) }).where(eq(agents.id, agentId));
    const finishedAt = new Date(Date.now() - 7 * HOUR);
    const bornAt = new Date(finishedAt.getTime() - 356_000);
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
    programs.push(other);
    await db.insert(issues).values({ id: issueId, companyId, title: "Cut by a pause", status: options.taskStatus ?? "in_progress",
      assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: cutRunId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
      status: "cancelled", runtimeMode: "legacy", executionStage: "settled", errorCode: "agent_paused",
      error: "Cancelled due to agent pause", contextSnapshot: { issueId }, startedAt: bornAt, finishedAt,
      processPid: other.pid!, processStartedAt: bornAt, processHostHash: currentProcessSpaceHash(), resultJson: pauseStop(finishedAt) });
    // The spawn's identity record. A sequence number the run's own events never reach: the settlement appends its event.
    await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId: cutRunId, seq: 100_000,
      eventType: "native.process_identity_recorded", stream: "system", level: "info", message: "identity",
      payload: { targetKind: "local", hostname: os.hostname(), processPid: other.pid!, processGroupId: null,
        processStartedAt: bornAt.toISOString() } });
    const environment = await environmentService(db).ensureLocalEnvironment(companyId);
    await db.insert(environmentLeases).values({ companyId, environmentId: environment.id, heartbeatRunId: cutRunId, issueId,
      provider: "local", status: "expired", leasePolicy: "ephemeral", releasedAt: new Date(finishedAt.getTime() + 70_000),
      metadata: { agentId, driver: "local" } });
    const [hold] = options.held === false ? [] : await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${cutRunId}`,
      status: "active", ownerType: "board", returnOwnerAgentId: agentId, previousOwnerAgentId: agentId,
      nextAction: "Reconcile the cut run.", evidence: { runId: cutRunId } }).returning();
    // The agent is busy elsewhere: an admitted run stays queued instead of launching a provider.
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" });
    return { companyId, agentId, issueId, cut: { id: cutRunId }, hold: hold ?? null };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function roleResumes(f: Fixture, by: typeof PERSON | null = PERSON) {
    await createAgentLifecycle(db).resumeAgent(f.agentId, "user", by ?? undefined);
    await work.process(f.agentId);
    expect((await state(f.agentId)).lifecycleState).toBe("ready");
  }
  const task = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const traceList = async (f: Fixture) => (await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
    eq(activityLog.entityType, "issue"), eq(activityLog.entityId, f.issueId), inArray(activityLog.action, TRACES)))
    .orderBy(asc(activityLog.createdAt))).map(entry => entry.details?.reason ? `${entry.action}:${entry.details.reason}` : entry.action);
  const settlements = async (f: Fixture) => (await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
    eq(activityLog.entityId, f.issueId), eq(activityLog.action, "issue.execution_recovery_settled")))).map(entry => entry.details);
  const continuations = async (f: Fixture) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
    .filter(run => run.contextSnapshot?.previousRunId === f.cut.id);
  const retries = async (f: Fixture) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))
    .filter(wake => wake.payload?.issueId === f.issueId && wake.idempotencyKey?.startsWith("task-retry:pause-resume:"));
  const later = (minutes: number) => () => new Date(Date.now() + minutes * 60_000);

  it("the settlement leaves the task to the resume, which continues the cut run: nothing blocks it", async () => {
    const f = await fixture();
    settlementAt = () => new Date();
    try { await roleResumes(f); } finally { settlementAt = null; }
    expect((await task(f)).status).toBe("in_progress");
    expect(await settlements(f)).not.toContainEqual(expect.objectContaining({ outcome: "blocked" }));
    const started = await continuations(f);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ agentId: f.agentId, status: "queued",
      contextSnapshot: { previousRunId: f.cut.id, explicitUserContinuation: { previousRunId: f.cut.id } } });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, PAUSE_CUT_WORK_CONTINUED]);
    // A later pass blocks nothing either.
    await settleUnrecoverableExecutions(db);
    expect((await task(f)).status).toBe("in_progress");
    // The resume's operation says when the pause was lifted.
    expect((await state(f.agentId)).lifecycleOperation).toMatchObject({ pauseLifted: { liftedAt: expect.any(String) } });
  });

  // The behaviour of studio.40, still what happens when the settlement passes after the window (a resume that never
  // looked at the task): it blocks the task, and the resume refuses it for good on the Board's stop proof.
  it("past the window, the settlement blocks the task as before, and the resume refuses it", async () => {
    const f = await fixture();
    settlementAt = later(16);
    try { await roleResumes(f); } finally { settlementAt = null; }
    expect((await task(f)).status).toBe("blocked");
    expect(await settlements(f)).toMatchObject([{ outcome: "blocked", replay: "not_authorized" }]);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: f.hold!.id, runId: f.cut.id,
      cause: "legacy_execution_requires_reconciliation" });
    expect(await continuations(f)).toHaveLength(0);
    expect(await retries(f)).toHaveLength(0);
    expect(await traceList(f)).toEqual([`${PAUSE_CUT_WORK_NOT_CONTINUED}:task_blocked_stop_not_proven`]);
  });

  it("a resume no person asked for: it says so, then the settlement blocks the task as before", async () => {
    const f = await fixture();
    settlementAt = () => new Date();
    try { await roleResumes(f, null); } finally { settlementAt = null; }
    expect((await task(f)).status).toBe("in_progress");
    expect(await traceList(f)).toEqual([`${PAUSE_CUT_WORK_NOT_CONTINUED}:resumed_without_a_person`]);
    await settleUnrecoverableExecutions(db);
    expect((await task(f)).status).toBe("blocked");
    expect(await settlements(f)).toMatchObject([{ outcome: "blocked" }]);
    expect(await continuations(f)).toHaveLength(0);
  });

  // STUDIO-0145: production, 4 Dec 2026 (TR-5097). The pause cut the run; while the role was paused stranded-work
  // recovery skipped the task, so no hold was made. The resume found none and filed nothing (`not_held`); twelve
  // seconds later stranded-work recovery made the hold, and the settlement blocked the task for good.
  describe("a cut run whose hold was not made yet when the resume reaches its task", () => {
    /** What stranded-work recovery does on a task whose latest run is a stopped legacy run (recovery/service.ts). */
    async function strandedWorkRecoveryPasses(f: Fixture) {
      const latest = await latestAgentWorkRunOnTask(db, { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId });
      if (latest?.id !== f.cut.id || await getExecutionBlocker(db, f.companyId, f.issueId)) return;
      const [source] = await db.select(legacyReconciliationRunFields).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.cut.id));
      if (source && await legacyExecutionNeedsReconciliationWithEvidence(db, source))
        await terminalizeLegacyExecution({ db, run: source, status: source.status, fromStatuses: [source.status] });
    }
    const holds = async (f: Fixture) => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));

    it("the resume makes the hold as stranded-work recovery would, and continues the cut run: nothing blocks the task", async () => {
      const f = await fixture({ held: false });
      await roleResumes(f);
      await strandedWorkRecoveryPasses(f);
      await settleUnrecoverableExecutions(db);
      expect((await task(f)).status).toBe("in_progress");
      expect(await settlements(f)).not.toContainEqual(expect.objectContaining({ outcome: "blocked" }));
      const started = await continuations(f);
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ agentId: f.agentId, contextSnapshot: { previousRunId: f.cut.id } });
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
      expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, PAUSE_CUT_WORK_CONTINUED]);
      const made = await holds(f);
      expect(made).toHaveLength(1);
      expect(made[0]).toMatchObject({ cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${f.cut.id}` });
      expect(made[0]!.status).not.toBe("active");
      const [filed] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.issueId),
        eq(activityLog.action, PAUSE_CUT_WORK_REQUEST_FILED)));
      expect(filed!.details).toMatchObject({ holdMadeAtResume: true });
    });

    it("a resume no person asked for makes no hold: unchanged", async () => {
      const f = await fixture({ held: false });
      await roleResumes(f, null);
      expect(await holds(f)).toHaveLength(0);
      expect(await traceList(f)).toEqual([`${PAUSE_CUT_WORK_NOT_CONTINUED}:resumed_without_a_person`]);
    });

    it("a task a wake request already waits for: no hold is made, as stranded-work recovery would make none", async () => {
      const f = await fixture({ held: false });
      await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation",
        reason: "issue_assigned", status: "queued", payload: { issueId: f.issueId } });
      await roleResumes(f);
      expect(await holds(f)).toHaveLength(0);
      expect(await traceList(f)).toEqual([`${PAUSE_CUT_WORK_NOT_CONTINUED}:not_held`]);
    });
  });

  describe("a task blocked for a real reason stays blocked", () => {
    it("a task a person blocked", async () => {
      const f = await fixture({ taskStatus: "blocked" });
      settlementAt = () => new Date();
      try { await roleResumes(f); } finally { settlementAt = null; }
      await settleUnrecoverableExecutions(db);
      expect((await task(f)).status).toBe("blocked");
      expect(await continuations(f)).toHaveLength(0);
      expect(await retries(f)).toHaveLength(0);
      expect(await traceList(f)).toContain(`${PAUSE_CUT_WORK_NOT_CONTINUED}:task_blocked`);
    });

    it("a blocked task whose blocker is not done", async () => {
      const f = await fixture({ taskStatus: "blocked" });
      const blockerId = randomUUID();
      await db.insert(issues).values({ id: blockerId, companyId: f.companyId, title: "Blocker", status: "todo" });
      await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blockerId, relatedIssueId: f.issueId, type: "blocks" });
      settlementAt = () => new Date();
      try { await roleResumes(f); } finally { settlementAt = null; }
      await settleUnrecoverableExecutions(db);
      expect((await task(f)).status).toBe("blocked");
      expect(await continuations(f)).toHaveLength(0);
      expect(await retries(f)).toHaveLength(0);
    });

    it("an in-progress task whose blocker is not done: nothing is filed, and the settlement then blocks it as before", async () => {
      const f = await fixture();
      const blockerId = randomUUID();
      await db.insert(issues).values({ id: blockerId, companyId: f.companyId, title: "Blocker", status: "todo" });
      await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blockerId, relatedIssueId: f.issueId, type: "blocks" });
      settlementAt = () => new Date();
      try { await roleResumes(f); } finally { settlementAt = null; }
      expect(await traceList(f)).toEqual([`${PAUSE_CUT_WORK_NOT_CONTINUED}:blocked_by_dependency`]);
      await settleUnrecoverableExecutions(db);
      expect((await task(f)).status).toBe("blocked");
      expect(await continuations(f)).toHaveLength(0);
      expect(await retries(f)).toHaveLength(0);
    });
  });

  it("the programs the cases started are stopped", async () => {
    for (const program of programs.splice(0)) {
      if (program.exitCode === null && program.signalCode === null) { program.kill("SIGKILL"); await once(program, "exit"); }
    }
  });
});
