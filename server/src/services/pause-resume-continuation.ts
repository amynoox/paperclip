import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { activityLog, agentWakeupRequests, budgetResumeClaims, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication, type LogActivityInput } from "./activity-log.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { retryTransientLockContention } from "./transient-lock-contention.js";
import { latestAgentWorkRunOnTask } from "./latest-agent-run.js";
import { AGENT_LIFECYCLE_STOP_REASON, AGENT_PAUSE_STOP_REASON, BUDGET_PAUSE_STOP_REASON, isGovernancePauseStop } from "./governance-pause-stop.js";
import type { PauseResumeOperation, ResumeRequester } from "../modules/agent-lifecycle/index.js";

/**
 * STUDIO-0074: when an agent becomes ready again after a pause, the runs that pause cut continue by themselves.
 *
 * Production, 18-20 Nov 2026: a manual pause cut the runs of a role; each left a hold that kept every later run of
 * its task from starting, and after the resume a person had to ask again on every task (a message, or Retry).
 * The product already continues the work a BUDGET pause cut, by filing the Retry of the board member who raised the
 * budget (budget-resume-continuation.ts); it leaves a manual pause out on purpose. The studio's owner decided on
 * 20 Nov 2026 that the resume of a role continues its cut work too.
 *
 * The lifecycle operation that made the agent ready says which pause was lifted and who asked to resume
 * (`pauseLifted`, modules/agent-lifecycle postgres.ts): the resume command saves the person in its own transaction.
 * For each open task of the agent whose latest run of that agent was cut during that pause, this files the
 * product's Retry in that person's name. Everything after that is the Retry's own path, so no rule is written twice:
 * - the same stop proof a person's request needs (explicit-native-continuation.ts): without it the request stays
 *   saved and nothing starts;
 * - the same refusal while a question, an approval or a card is pending;
 * - accepted only while the cut run is still the agent's latest run on the task (task-retry.ts), and retired as
 *   soon as a newer run exists.
 * Checked here, before filing: a person asked, signed in by a source the Retry accepts; the cut run's hold still
 * holds the task; the task is not blocked and has no unresolved blocker; no request of a person already waits.
 * STUDIO-0107: a task blocked by that hold itself (its receipt names the cut run and the status has not moved since)
 * gets its previous status back in the transaction that files the Retry, once the server proves the stop on the
 * facts of the Board's reconciliation (`agent.pause_cut_work_unblocked`); without that proof it keeps its hold.
 * STUDIO-0118: when nothing is filed because no person asked, the source is refused, the task is blocked for another
 * reason or waits for a blocker, the cut run's own hold is settled, on the same server proof, as the Board's
 * reconciliation settles it (`agent.pause_cut_hold_settled`); the task's status is not touched.
 * STUDIO-0146: a cut legacy run whose hold was not made yet (stranded-work recovery skips a paused role's tasks) gets
 * it at the resume, by stranded-work recovery's own call, before anything is decided (`holdMadeAtResume` on the
 * entries); otherwise the resume found no hold, filed nothing, and the hold made a moment later blocked the task.
 *
 * The task's activity says what happened, with who asked and how that person was signed in:
 * - `agent.pause_cut_work_not_continued`: nothing was filed, with the reason;
 * - `agent.pause_cut_work_request_filed`: the request is filed; written in the transaction that files it;
 * - `agent.pause_cut_work_kept`: the filed request waits (stop proof, a person's decision), with the reason;
 * - `agent.pause_cut_work_continued`: written when the run starts, at once or later (recordPauseCutWorkContinued,
 *   called where the Retry's run is created).
 *
 * Not looked at: a run a budget pause cut (it has its own continuation); a run cut before the pause that is being
 * lifted, unless the lifted pause cancelled a request filed for it (the resume files it again; a request a person
 * cancelled is never filed again); a ready state that follows no pause (first setup). A filed request starts
 * only while its task is neither blocked nor waiting for a blocker (pauseCutWorkRequestMayStart, called where
 * it is dispatched). One entry per cut run and per reason. Not covered: a server stop between the agent's
 * readiness and this call (nothing is filed and nothing is recorded; the task stays held and listed).
 */
export const PAUSE_CUT_WORK_CONTINUED = "agent.pause_cut_work_continued";
export const PAUSE_CUT_WORK_NOT_CONTINUED = "agent.pause_cut_work_not_continued";
export const PAUSE_CUT_WORK_REQUEST_FILED = "agent.pause_cut_work_request_filed";
export const PAUSE_CUT_WORK_KEPT = "agent.pause_cut_work_kept";
/** STUDIO-0107: the cut run's own hold had blocked the task; the resume gave it back its status, on the server's stop proof. */
export const PAUSE_CUT_WORK_UNBLOCKED = "agent.pause_cut_work_unblocked";
/** STUDIO-0118: nothing continues the cut run now, and its own hold was settled on the server's stop proof. */
export const PAUSE_CUT_HOLD_SETTLED = "agent.pause_cut_hold_settled";
export const PAUSE_RESUME_ACTOR_ID = "pause-resume";
const RETRY_KEY = "pause-resume:";
/** The idempotency key of the filed Retry, as task-retry.ts stores it: this prefix, the cut run, the ready operation. */
export const PAUSE_RESUME_RETRY_KEY_PREFIX = `task-retry:${RETRY_KEY}`;

const CUT_RUNS_READ_AT_MOST = 500;
const OPEN_TASK_STATUSES = ["todo", "in_progress", "in_review", "blocked"];
const LIVE_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"];
/** The errors a pause leaves on a request it cancels. A request cancelled any other way was cancelled on purpose. */
const PAUSE_STOP_ERRORS = [AGENT_LIFECYCLE_STOP_REASON, AGENT_PAUSE_STOP_REASON, BUDGET_PAUSE_STOP_REASON];
/** A filed request the pause that started at `pausedAt` cancelled before its run started. */
const cancelledByPauseSince = (pausedAt: Date) => and(eq(agentWakeupRequests.reason, "task_retry"),
  eq(agentWakeupRequests.status, "cancelled"), inArray(agentWakeupRequests.error, PAUSE_STOP_ERRORS),
  sql`coalesce(${agentWakeupRequests.finishedAt}, ${agentWakeupRequests.updatedAt}) >= ${pausedAt.toISOString()}::timestamptz`);
/**
 * The sign-in sources the product's Retry accepts for its requester (task-retry.ts, taskRetryIntentSchema). Any
 * other source is refused here: it must never be filed as an ordinary session.
 */
const RETRY_ACTOR_SOURCES = ["local_implicit", "session", "board_key", "cloud_tenant"];
/**
 * The waits of the continuation gate that mean: the previous run is not proven stopped yet.
 * `previous_execution_unverified`: the gate cannot confirm that the previous attempt stopped before it started work
 * (for example a legacy run whose recorded adapter is not a conversation adapter). The request is kept as for any
 * stop not proven, and gets the same note after thirty minutes.
 */
const STOP_NOT_PROVEN_WAITS = new Set(["remote_cleanup", "local_cleanup", "process_identity_missing", "process_running",
  "execution_settling", "cleanup_pending", "controller_settling", "previous_execution_unverified"]);

type RequestTaskRetry = typeof import("./task-retry.js").requestTaskRetry;
type Record_ = (db: Db, input: LogActivityInput, publications?: ActivityPublication[]) => Promise<unknown>;

export type PauseResumeContinuation = {
  companyId: string;
  agentId: string;
  /** The operation that made the agent ready: one evaluation of a cut run per ready operation. */
  readyOperationId: string;
  /** When the pause that was lifted started. Only runs cut since then are looked at. */
  pausedAt: Date;
  /** The person who asked to resume during that pause; null when no person did. */
  requestedBy: ResumeRequester | null;
  /** Dispatches the filed Retry now; the deferred-receipt worker dispatches it too. */
  resumeTaskRetry: (companyId: string, requestId: string) => Promise<unknown>;
  /** The Retry path; defaults to requestTaskRetry. */
  requestRetry?: RequestTaskRetry;
  /** The product's reading of a task's blockers; defaults to the issue service's. */
  dependencyReady?: (issueId: string) => Promise<boolean>;
  /** Writes an activity entry; defaults to logActivity. */
  record?: Record_;
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** What the operation that made an agent ready says about the pause it lifted; null when it followed no pause. */
export function pauseLiftedOf(operation: unknown): { readyOperationId: string; pausedAt: Date; requestedBy: ResumeRequester | null } | null {
  const lifted = (operation as PauseResumeOperation | null | undefined)?.pauseLifted;
  const id = (operation as PauseResumeOperation | null | undefined)?.id;
  if (!lifted || !id || !lifted.pausedAt) return null;
  const pausedAt = new Date(lifted.pausedAt);
  if (!Number.isFinite(pausedAt.getTime())) return null;
  const by = lifted.requestedBy;
  return { readyOperationId: id, pausedAt,
    requestedBy: by && typeof by.userId === "string" && by.userId && typeof by.source === "string" ? by : null };
}

/** STUDIO-0135: how long after a pause is lifted the settlement leaves the holds of the runs it cut to the resume. */
export const PAUSE_CUT_LEFT_TO_RESUME_MS = 15 * 60_000;

/**
 * STUDIO-0135. Production, 3 Dec 2026 01:27 UTC (TR-4854) and 2 Dec 2026 (TR-4376): a pause cut a run, its task stayed
 * `in_progress` under the cut run's hold during the pause (STUDIO-0076), and the role was resumed. Between the role's
 * readiness and the moment the resume looked at that task (the ready hook looks at the cut tasks one after the other,
 * after the other steps of the ready hook), the settlement of unrecoverable executions passed: the role was no longer
 * paused and no request of a person waited yet, so it blocked the task (receipt legacyCancellationBlock). The resume
 * then took the path of a task its hold had blocked (STUDIO-0107), whose stop proof is the Board's reconciliation:
 * a recorded process number now used by a later program counts there as the run still running, and the refusal is
 * final (`task_blocked_stop_not_proven`). The task stayed `blocked` until a person moved it to `todo`; on the same
 * resume the other cut tasks of the role, looked at before the settlement passed, took the Retry path and restarted.
 *
 * True while the hold of `run` is left to the resume: the role is ready after a pause lifted less than
 * PAUSE_CUT_LEFT_TO_RESUME_MS ago, that pause cut the run (it ended after the pause started), the run is still its
 * agent's latest run on a task it still owns and that is open, it is not a budget's, and the resume of that lifted
 * pause has not yet written what it did with it (`agent.pause_cut_work_not_continued` or
 * `agent.pause_cut_work_request_filed`). After that, or once the window has passed (a resume that failed or never
 * ran), the settlement takes its usual path.
 */
export async function pauseCutRunLeftToResume(db: Db, input: {
  companyId: string; issueId: string; now: Date;
  run: { id: string; agentId: string; status: string; finishedAt: Date | null; updatedAt: Date; resultJson: Record<string, unknown> | null };
  agent: { lifecycleState: string; lifecycleOperation: unknown } | undefined;
  task: { assigneeAgentId: string | null; status: string };
}) {
  if (input.agent?.lifecycleState !== "ready") return false;
  const lifted = pauseLiftedOf(input.agent.lifecycleOperation);
  const liftedAt = new Date(String((input.agent.lifecycleOperation as PauseResumeOperation | null)?.pauseLifted?.liftedAt ?? ""));
  if (!lifted || !Number.isFinite(liftedAt.getTime())) return false;
  if (input.now.getTime() - liftedAt.getTime() >= PAUSE_CUT_LEFT_TO_RESUME_MS) return false;
  const { run } = input;
  if (!isGovernancePauseStop(run) || cutForBudget(run)) return false;
  if ((run.finishedAt ?? run.updatedAt).getTime() < lifted.pausedAt.getTime()) return false;
  if (input.task.assigneeAgentId !== run.agentId || !OPEN_TASK_STATUSES.includes(input.task.status)) return false;
  const latest = await latestAgentWorkRunOnTask(db, { companyId: input.companyId, agentId: run.agentId, issueId: input.issueId });
  if (latest?.id !== run.id) return false;
  const [budgetClaim] = await db.select({ id: budgetResumeClaims.runId }).from(budgetResumeClaims)
    .where(eq(budgetResumeClaims.runId, run.id)).limit(1);
  if (budgetClaim) return false;
  const [looked] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, input.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, input.issueId),
    inArray(activityLog.action, [PAUSE_CUT_WORK_NOT_CONTINUED, PAUSE_CUT_WORK_REQUEST_FILED]),
    sql`${activityLog.details}->>'interruptedRunId' = ${run.id}`,
    sql`${activityLog.details}->>'readyOperationId' = ${lifted.readyOperationId}`)).limit(1);
  return !looked;
}

/** A stop a budget caused has its own continuation (budget-resume-continuation.ts). */
export function cutForBudget(run: { resultJson: Record<string, unknown> | null }) {
  const pauseStop = record(run.resultJson?.pauseStop);
  const holds = Array.isArray(pauseStop.holds) ? pauseStop.holds : [];
  return holds.includes("budget") || pauseStop.companyPauseReason === "budget"
    || record(run.resultJson?.cancellation).reason === BUDGET_PAUSE_STOP_REASON;
}

const runIssueId = sql<string | null>`coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.nativeIssueId}::text,
  ${heartbeatRuns.contextSnapshot}->>'issueId')`;
const runEndedAt = sql<Date>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`;
const cutRunFields = { id: heartbeatRuns.id, issueId: runIssueId, status: heartbeatRuns.status, endedAt: runEndedAt,
  resultJson: heartbeatRuns.resultJson };

export async function continueRunsCutByPause(db: Db, input: PauseResumeContinuation) {
  const { companyId, agentId } = input;
  // Runs that never started are read too: a pause cuts queued runs as well.
  const cancelled = await db.select(cutRunFields).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
    eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "cancelled"), sql`${runEndedAt} >= ${input.pausedAt.toISOString()}::timestamptz`))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(CUT_RUNS_READ_AT_MOST);
  // Requests an earlier resume filed and that the lifted pause cancelled: their tasks are looked at again.
  const lost = await db.select({ issueId: sql<string | null>`${agentWakeupRequests.payload}->>'issueId'` }).from(agentWakeupRequests)
    .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
      cancelledByPauseSince(input.pausedAt),
      sql`${agentWakeupRequests.idempotencyKey} like ${`${PAUSE_RESUME_RETRY_KEY_PREFIX}%`}`))
    .orderBy(desc(agentWakeupRequests.requestedAt)).limit(CUT_RUNS_READ_AT_MOST);
  const issueIds = [...new Set([
    ...cancelled.filter(run => run.issueId && isGovernancePauseStop(run) && !cutForBudget(run)).map(run => run.issueId!),
    ...lost.map(wake => wake.issueId).filter((id): id is string => Boolean(id))])];
  const result = { candidates: 0, continued: 0, kept: 0, notContinued: 0 };
  const failures: unknown[] = [];
  for (const issueId of issueIds) {
    // One task's failure must not stop the others. It is not swallowed: see below.
    try {
      const outcome = await continueOne(db, input, issueId);
      if (!outcome) continue;
      result.candidates += 1;
      result[outcome] += 1;
    } catch (error) {
      failures.push(error);
      logger.error({ err: error, companyId, agentId, issueId, readyOperationId: input.readyOperationId },
        "a run cut by a pause could not be continued, or its record could not be written, at the resume");
    }
  }
  // A failure, of a record above all, must not pass in silence: the lifecycle worker reports the ready hook's error.
  if (failures.length) {
    throw new AggregateError(failures, `the continuation of runs cut by a pause failed for ${failures.length} task(s) of agent ${agentId}`);
  }
  return result;
}

async function continueOne(db: Db, input: PauseResumeContinuation, issueId: string): Promise<"continued" | "kept" | "notContinued" | null> {
  const { companyId, agentId, readyOperationId } = input;
  const write = input.record ?? logActivity;
  const [task] = await db.select({ id: issues.id, status: issues.status, statusVersion: issues.statusVersion,
    executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId }).from(issues).where(and(
    eq(issues.companyId, companyId), eq(issues.id, issueId), eq(issues.assigneeAgentId, agentId),
    inArray(issues.status, OPEN_TASK_STATUSES)));
  // Closed, or no longer this agent's task: not its work any more.
  if (!task) return null;
  // The agent's latest attempt, as the Retry reads it (task-retry.ts): a run retired before it started (superseded,
  // or a suppressed repair) is not an attempt and does not hide the run the pause cut. STUDIO-0141: nor does a run
  // retired before it started with another code, when the cut run ended after it (latest-agent-run.ts).
  const latest = await latestAgentWorkRunOnTask(db, { companyId, agentId, issueId });
  const cut = latest ? { id: latest.id, status: latest.status, resultJson: latest.resultJson,
    endedAt: latest.finishedAt ?? latest.updatedAt } : undefined;
  // The agent already ran on the task after the cut, or its latest run ended another way: nothing to continue.
  if (!cut || !isGovernancePauseStop(cut) || cutForBudget(cut)) return null;
  // A run an earlier pause cut is not this resume's, unless the lifted pause cancelled the request filed for it:
  // a new pause cancels a kept request, and nothing else would file it again. A request a person cancelled stays so.
  let replacesRetryRequestId: string | null = null;
  if (new Date(cut.endedAt).getTime() < input.pausedAt.getTime()) {
    const [lostRequest] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
      cancelledByPauseSince(input.pausedAt),
      sql`${agentWakeupRequests.idempotencyKey} like ${`${PAUSE_RESUME_RETRY_KEY_PREFIX}${cut.id}:%`}`))
      .orderBy(desc(agentWakeupRequests.requestedAt)).limit(1);
    if (!lostRequest) return null;
    replacesRetryRequestId = lostRequest.id;
  }
  const [budgetClaim] = await db.select({ id: budgetResumeClaims.runId }).from(budgetResumeClaims)
    .where(eq(budgetResumeClaims.runId, cut.id)).limit(1);
  if (budgetClaim) return null;
  // One evaluation of a cut run per ready operation.
  const [evaluated] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
    inArray(activityLog.action, [PAUSE_CUT_WORK_NOT_CONTINUED, PAUSE_CUT_WORK_REQUEST_FILED]),
    sql`${activityLog.details}->>'interruptedRunId' = ${cut.id}`,
    sql`${activityLog.details}->>'readyOperationId' = ${readyOperationId}`)).limit(1);
  if (evaluated) return null;

  const person = input.requestedBy;
  // STUDIO-0146: the cut run's hold, not made yet, is made now as stranded-work recovery would make it a moment later.
  const holdMadeAtResume = Boolean(person && RETRY_ACTOR_SOURCES.includes(person.source)
    && await holdCutRunNotHeldYet(db, { companyId, agentId, issueId, cutRunId: cut.id, task }));
  const entry = (action: string, details: Record<string, unknown>): LogActivityInput => ({ companyId, actorType: "system",
    actorId: PAUSE_RESUME_ACTOR_ID, agentId, action, entityType: "issue", entityId: issueId,
    details: { interruptedRunId: cut.id, readyOperationId,
      ...(person ? { resumedByUserId: person.userId, actorSource: person.source } : {}),
      ...(replacesRetryRequestId ? { replacesRetryRequestId } : {}), ...(holdMadeAtResume ? { holdMadeAtResume } : {}),
      ...details } });
  const refuse = async (reason: string, details: Record<string, unknown> = {}) => {
    await recordOnce(db, write, entry(PAUSE_CUT_WORK_NOT_CONTINUED, { reason, ...details }));
    return "notContinued" as const;
  };

  const blocker = await getExecutionBlocker(db, companyId, issueId);
  // STUDIO-0118: when nothing will continue the cut run now, its own hold must not outlive the pause. Settling it
  // is the system's act, on the server's proof that the run stopped: no person is needed, the task's status stays.
  const ownHoldId = blocker?.recoveryActionId && blocker.runId === cut.id ? blocker.recoveryActionId : null;
  const refuseAfterSettlingOwnHold = async (reason: string, details: Record<string, unknown> = {}) => {
    if (ownHoldId) await settleProvenOwnHold(db, write, { companyId, agentId, issueId, cutRunId: cut.id,
      recoveryActionId: ownHoldId, entry: settled => entry(PAUSE_CUT_HOLD_SETTLED, settled) });
    return refuse(reason, details);
  };
  if (!person) return refuseAfterSettlingOwnHold("resumed_without_a_person");
  if (!RETRY_ACTOR_SOURCES.includes(person.source)) return refuseAfterSettlingOwnHold("resume_source_not_allowed");
  // No hold: a run that needs no reconciliation, a reconciled run, or a task a person's request already released.
  // The task's ordinary wakes start it; this files nothing. (A cut run whose hold was simply not made yet got it above.)
  if (!blocker?.recoveryActionId) return refuse("not_held");
  if (blocker.runId !== cut.id) return refuse("held_for_another_reason",
    { recoveryActionId: blocker.recoveryActionId, cause: blocker.cause });
  // STUDIO-0107: a task blocked by the cut run's own hold (its settlement, or stranded-work recovery, under this
  // hold) is not the role's block. Any other block is the role's or a person's: left alone.
  const ownBlock = task.status === "blocked"
    ? await ownCancellationBlock(db, { companyId, agentId, cutRunId: cut.id, recoveryActionId: blocker.recoveryActionId, task })
    : null;
  if (task.status === "blocked" && !ownBlock) return refuseAfterSettlingOwnHold("task_blocked");
  const dependencyReady = input.dependencyReady ?? (async (id: string) =>
    (await (await import("./issues.js")).issueService(db).getDependencyReadiness(id)).isDependencyReady);
  if (!await dependencyReady(issueId)) return refuseAfterSettlingOwnHold("blocked_by_dependency");
  const [waiting] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
    inArray(agentWakeupRequests.status, LIVE_WAKE_STATUSES), eq(agentWakeupRequests.requestedByActorType, "user"),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`)).limit(1);
  // A message kept during the pause, or a Retry: that request continues the cut run by the same path.
  if (waiting) return refuse("already_requested_by_person", { wakeRequestId: waiting.id });
  if (ownBlock) {
    // The block is undone only on the facts the Board's reconciliation checks, read by the server itself.
    const notProven = await stopNotProvenByServer(db, { companyId, issueId, agentId, cutRunId: cut.id });
    if (notProven) return refuse("task_blocked_stop_not_proven", { recoveryActionId: blocker.recoveryActionId, stopProof: notProven });
  }

  // The Retry and its record commit together: no request is ever filed without its entry on the task. The task's
  // status, given back when the hold had blocked it, commits with them, or not at all.
  const requestRetry = input.requestRetry ?? (await import("./task-retry.js")).requestTaskRetry;
  const publications: ActivityPublication[] = [];
  let requestId: string | null = null;
  try {
    requestId = await db.transaction(async tx => {
      if (ownBlock) {
        const restored = await restoreOwnBlockedStatus(tx as unknown as Db, { companyId, agentId, issueId, ownBlock });
        if (!restored) throw new NotFiled("task_blocked");
        await write(tx as unknown as Db, entry(PAUSE_CUT_WORK_UNBLOCKED, { recoveryActionId: ownBlock.recoveryActionId,
          restoredStatus: ownBlock.previousStatus, blockedStatusVersion: ownBlock.statusVersion }), publications);
      }
      const receipt = await requestRetry({ db: tx as unknown as Db, companyId, issueId, observedRunId: cut.id,
        actorId: person.userId, actorSource: person.source,
        idempotencyKey: `${RETRY_KEY}${cut.id}:${readyOperationId}` });
      // The cut run is no longer the agent's latest run on the task, or the task was closed or handed over.
      if (!receipt.accepted || !receipt.requestId) {
        if (ownBlock) throw new NotFiled("already_continued");
        return null;
      }
      await write(tx as unknown as Db, entry(PAUSE_CUT_WORK_REQUEST_FILED, { retryRequestId: receipt.requestId }), publications);
      return receipt.requestId;
    });
  } catch (error) {
    // Nothing was committed: the task keeps its block and its hold.
    if (error instanceof NotFiled) return refuse(error.reason);
    // A refusal the Retry path names is this resume's answer; anything else is a failure.
    if (!(error instanceof HttpError) || error.status < 400 || error.status >= 500) throw error;
    const code = (error.details as { code?: unknown } | undefined)?.code;
    return refuse(typeof code === "string" ? code : `retry_refused_${error.status}`);
  }
  for (const publication of publications) publishActivity(publication);
  if (!requestId) return refuse("already_continued");

  // Dispatch now. Where the Retry's run is created, recordPauseCutWorkContinued writes the "continued" entry.
  await input.resumeTaskRetry(companyId, requestId).catch(error =>
    logger.warn({ err: error, companyId, issueId, requestId }, "the Retry of a run cut by a pause stays queued"));
  const [next] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
    sql`${heartbeatRuns.contextSnapshot}->>'previousRunId' = ${cut.id}`)).limit(1);
  if (next) return "continued";
  const [wake] = await db.select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error,
    payload: agentWakeupRequests.payload }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.id, requestId)));
  if (wake?.status !== "deferred_issue_execution") {
    return refuse("retry_not_started", { retryRequestId: requestId, retryStatus: wake?.status ?? null,
      ...(wake?.error ? { retryError: wake.error } : {}) });
  }
  // The gate keeps the request: it starts by itself once the wait clears. Kept, not refused.
  const wait = record(record(wake.payload).executionWait).reason;
  const reason = typeof wait !== "string" ? "retry_saved_not_dispatched"
    : STOP_NOT_PROVEN_WAITS.has(wait) ? "stop_not_proven" : wait === "decision_pending" ? "waiting_for_person" : wait;
  await recordOnce(db, write, entry(PAUSE_CUT_WORK_KEPT, { reason, retryRequestId: requestId, ...(typeof wait === "string" ? { wait } : {}) }));
  return "kept";
}

/** One entry per cut run and per reason: a second identical refusal or wait is not written again. */
async function recordOnce(db: Db, write: Record_, input: LogActivityInput) {
  const details = record(input.details);
  const [same] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, input.companyId), eq(activityLog.entityType, input.entityType),
    eq(activityLog.entityId, input.entityId), eq(activityLog.action, input.action),
    sql`${activityLog.details}->>'interruptedRunId' = ${String(details.interruptedRunId)}`,
    sql`${activityLog.details}->>'reason' = ${String(details.reason)}`)).limit(1);
  if (same) return false;
  await write(db, input);
  return true;
}

/** A refusal decided inside the filing transaction: it rolls back whatever that transaction wrote. */
class NotFiled extends Error {
  constructor(readonly reason: string) { super(reason); }
}

/**
 * STUDIO-0146. Production, 4 Dec 2026 (TR-5097, TR-5260): a pause cut a legacy run at 13:29:49; while the role was
 * paused, stranded-work recovery skipped its task (STUDIO-0076), so no hold was made. The resume reached the task at
 * 13:39:13, found no hold and filed nothing (`not_held`); twelve seconds later stranded-work recovery made the hold
 * (terminalizeLegacyExecution, recovery/service.ts), and the settlement of unrecoverable executions blocked the task
 * at 13:39:40, because the resume had already looked at it (STUDIO-0135). The task stayed blocked until a person
 * with the right to reconcile it came. "No hold" meant "no hold yet", not "nothing to reconcile".
 *
 * Makes the hold now, with the very call stranded-work recovery makes on a task whose latest run is a stopped legacy
 * run that needs reconciliation, so that the resume treats it at once on its usual path (the Retry in the person's
 * name, its stop proof, or STUDIO-0118's settlement). Only for an open task not under review, no live run on it
 * other than the cut run, no live wake request for it (stranded-work recovery skips such a task too), no hold on it
 * yet and none ever made for this run (a reconciled run gets none again), the cut run legacy, started (a run cut
 * before it started did no work) and still needing reconciliation. True when a hold was made.
 */
async function holdCutRunNotHeldYet(db: Db, input: { companyId: string; agentId: string; issueId: string; cutRunId: string;
  task: { status: string; executionRunId: string | null; checkoutRunId: string | null } }) {
  const { companyId, agentId, issueId, cutRunId, task } = input;
  if (!["todo", "in_progress"].includes(task.status)) return false;
  if ([task.executionRunId, task.checkoutRunId].some(runId => runId && runId !== cutRunId)) return false;
  if ((await getExecutionBlocker(db, companyId, issueId))?.recoveryActionId) return false;
  // A hold already made for this run, even one a person has since reconciled, is never made again.
  const [made] = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
    eq(issueRecoveryActions.fingerprint, `legacy-execution:${cutRunId}`))).limit(1);
  if (made) return false;
  const [liveWake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), inArray(agentWakeupRequests.status, LIVE_WAKE_STATUSES),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`)).limit(1);
  if (liveWake) return false;
  const { legacyReconciliationRunFields, legacyExecutionNeedsReconciliationWithEvidence, terminalizeLegacyExecution } =
    await import("./legacy-execution-recovery.js");
  const [run] = await db.select(legacyReconciliationRunFields).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, cutRunId))).limit(1);
  // A run the pause cut before it started did no work: the resume leaves it as before (not_held).
  if (!run || run.agentId !== agentId || run.runtimeMode !== "legacy" || !run.startedAt) return false;
  if (!await legacyExecutionNeedsReconciliationWithEvidence(db, run)) return false;
  // A row lock held past the settlement's lock_timeout rolls the whole transaction back: it is run again, as the
  // official settlement of a legacy run does (heartbeat/run-lifecycle.ts).
  await retryTransientLockContention(() => terminalizeLegacyExecution({ db, run, status: run.status, fromStatuses: [run.status] }));
  return Boolean((await getExecutionBlocker(db, companyId, issueId))?.recoveryActionId);
}

type OwnBlock = { recoveryActionId: string; statusVersion: number; previousStatus: string };
const RESTORABLE_STATUSES = ["todo", "in_progress", "in_review"];
const LEGACY_HOLD_CAUSE = "legacy_execution_requires_reconciliation";

/**
 * STUDIO-0107. Production, 26 Nov 2026: after the pause of a pose window, the cut runs' holds had blocked their tasks
 * (the hold's settlement, or stranded-work recovery, wrote the receipt legacyCancellationBlock), the resume refused
 * them as blocked, and eleven tasks waited for the Board's reconciliation while their roles could not lift them.
 * The block is this hold's own when the hold is the legacy hold of this cut run, not reconciled nor kept for a
 * workspace, and its receipt names this run with the task's current status version (the status has not moved since);
 * as legacy-execution-recovery.ts requires before it restores a block of its own. Null otherwise: the role's or a
 * person's block is never undone here.
 */
async function ownCancellationBlock(db: Db, input: { companyId: string; agentId: string; cutRunId: string;
  recoveryActionId: string; task: { status: string; statusVersion: number; executionRunId: string | null; checkoutRunId: string | null } }): Promise<OwnBlock | null> {
  const { task } = input;
  if (task.status !== "blocked" || task.executionRunId || task.checkoutRunId) return null;
  const [hold] = await db.select({ id: issueRecoveryActions.id, cause: issueRecoveryActions.cause,
    fingerprint: issueRecoveryActions.fingerprint, evidence: issueRecoveryActions.evidence })
    .from(issueRecoveryActions).where(and(eq(issueRecoveryActions.companyId, input.companyId),
      eq(issueRecoveryActions.id, input.recoveryActionId))).limit(1);
  if (!hold || hold.cause !== LEGACY_HOLD_CAUSE || hold.fingerprint !== `legacy-execution:${input.cutRunId}`) return null;
  const evidence = record(hold.evidence);
  if (evidence.runId !== input.cutRunId || ["executionReconciliation", "workspaceRestoreFailure", "workspaceRestoreRecovery",
    "systemRecovery"].some(key => key in evidence)) return null;
  const receipt = record(evidence.legacyCancellationBlock);
  if (receipt.runId !== input.cutRunId || Number(receipt.statusVersion) !== task.statusVersion
    || !RESTORABLE_STATUSES.includes(String(receipt.previousStatus))) return null;
  return { recoveryActionId: hold.id, statusVersion: task.statusVersion, previousStatus: String(receipt.previousStatus) };
}

/**
 * The server's own proof that the cut run's execution stopped: the checks of the Board's reconciliation
 * (validateExecutionReconciliation: run cancelled and owned by the assignee, no live process of it on this server,
 * no coordinator lease nor linked continuation, no unreleased environment lease). Null when proven; otherwise what
 * is missing. It writes nothing and records no reconciliation: the Retry below keeps its own gate.
 */
async function stopNotProvenByServer(db: Db, input: { companyId: string; issueId: string; agentId: string; cutRunId: string }) {
  const { validateExecutionReconciliation } = await import("./execution-recovery-resolution.js");
  try {
    await validateExecutionReconciliation({ db, companyId: input.companyId, issueId: input.issueId, agentId: input.agentId,
      sourceRunId: input.cutRunId, decision: pauseStopDecision(input.cutRunId) });
    return null;
  } catch (error) {
    if (error instanceof HttpError && error.status >= 400 && error.status < 500) return error.message;
    throw error;
  }
}

const pauseStopDecision = (cutRunId: string) => ({ runId: cutRunId, providerStopped: true as const, actionOutcome: "mixed" as const,
  outcomeEvidence: "Cut by a pause of the role; the server checks the stop before the resume continues the work." });

/** STUDIO-0118: the reason a settlement of the cut run's own hold records on the task. */
const HOLD_SETTLED_REASON = "pause_stop_proven_at_resume";
/** The reason of the system wake the dependency changes send (dependency-change-wakes.ts). */
const DEPENDENCY_WAKE_REASON = "issue_blockers_resolved";

/**
 * STUDIO-0118. Production, 29 Nov 2026 (TR-3243): a Board pause for a deploy cut a run; at the resume its task was
 * blocked for another reason, so nothing was filed, and the cut run's hold stayed. The task's blocker was done two
 * hours later; its dependency wake was skipped (`execution_reconciliation_required`) and the task stayed blocked for
 * hours, with another role waiting on it. Only a person could settle that hold, although the stop was expected and
 * the server proves it.
 *
 * Settles the cut run's own legacy hold as the Board's reconciliation of a blocked task does (STUDIO-0048,
 * routes/issues.ts): the server's stop proof (validateExecutionReconciliation), the reconciliation recorded without
 * a continuation (markExecutionReconciliation, `dependencyBlockedOnly`: the task's next wake starts the work, with a
 * fresh session), then the action resolved `restored` (resolveActiveForIssue). The task's status is not touched.
 * In the task's lock, with its entry, all or nothing. Left alone: a hold that is no longer this cut run's own, one
 * that keeps files to repair or recover, one already reconciled (so one settlement per hold), one a request waits
 * behind (a person's request, or a wake kept behind this hold: their own path settles it), and a stop not proven.
 * A system dependency wake (`issue_blockers_resolved`) kept behind the hold does not stop the settlement: it waits
 * for it, and the deferred-receipt sweep admits it once the hold is resolved.
 */
async function settleProvenOwnHold(db: Db, write: Record_, input: { companyId: string; agentId: string; issueId: string;
  cutRunId: string; recoveryActionId: string; entry: (details: Record<string, unknown>) => LogActivityInput }) {
  const { companyId, agentId, issueId, cutRunId } = input;
  const publications: ActivityPublication[] = [];
  const settled = await db.transaction(async tx => {
    const txDb = tx as unknown as Db;
    const [locked] = await tx.select({ assigneeAgentId: issues.assigneeAgentId }).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))).for("update");
    if (!locked || locked.assigneeAgentId !== agentId) return false;
    const [hold] = await tx.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.sourceIssueId, issueId), eq(issueRecoveryActions.id, input.recoveryActionId))).for("update");
    const evidence = record(hold?.evidence);
    if (!hold || hold.cause !== LEGACY_HOLD_CAUSE || hold.fingerprint !== `legacy-execution:${cutRunId}` || evidence.runId !== cutRunId
      || ["executionReconciliation", "workspaceRestoreFailure", "workspaceRestoreRecovery", "systemRecovery"].some(key => key in evidence)) return false;
    const open = ["active", "escalated"].includes(hold.status);
    if (!open && record(evidence.automaticRecovery).replay !== "blocked") return false;
    const [waiting] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
      or(and(inArray(agentWakeupRequests.status, LIVE_WAKE_STATUSES), eq(agentWakeupRequests.requestedByActorType, "user")),
        // A system dependency wake kept behind this hold waits for its settlement: the deferred-receipt sweep admits
        // it once the hold is resolved. Waiting for it here would hold both for ever.
        and(eq(agentWakeupRequests.status, "deferred_issue_execution"),
          sql`${agentWakeupRequests.payload}->'executionWait'->>'recoveryActionId' = ${hold.id}`,
          sql`${agentWakeupRequests.reason} is distinct from ${DEPENDENCY_WAKE_REASON}`)))).limit(1);
    if (waiting) return false;
    if (await stopNotProvenByServer(txDb, { companyId, issueId, agentId, cutRunId })) return false;
    const { markExecutionReconciliation } = await import("./execution-recovery-resolution.js");
    const { issueRecoveryActionService } = await import("./issue-recovery-actions.js");
    // As the Board does for a hold automatic recovery already settled: reopened, then resolved with the evidence.
    if (!open) await tx.update(issueRecoveryActions).set({ status: "active", outcome: null, resolvedAt: null })
      .where(eq(issueRecoveryActions.id, hold.id));
    await markExecutionReconciliation(txDb, hold, pauseStopDecision(cutRunId), PAUSE_RESUME_ACTOR_ID, undefined,
      { dependencyBlockedOnly: true });
    const resolved = await issueRecoveryActionService(txDb).resolveActiveForIssue({ companyId, sourceIssueId: issueId,
      actionId: hold.id, status: "resolved", outcome: "restored",
      resolutionNote: "The run a pause cut is proven stopped by the server; its hold was settled at the resume. No work was replayed." }, txDb);
    if (!resolved) throw new Error(`the hold ${hold.id} of a run cut by a pause could not be resolved`);
    await write(txDb, input.entry({ reason: HOLD_SETTLED_REASON, recoveryActionId: hold.id, previousHoldStatus: hold.status }), publications);
    return true;
  });
  for (const publication of publications) publishActivity(publication);
  return settled;
}

/** Gives the task back the status the hold took, under the task's lock, only if nothing moved since the check. */
async function restoreOwnBlockedStatus(tx: Db, input: { companyId: string; agentId: string; issueId: string; ownBlock: OwnBlock }) {
  const [locked] = await tx.select({ status: issues.status, statusVersion: issues.statusVersion, assigneeAgentId: issues.assigneeAgentId,
    executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId }).from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.issueId))).for("update");
  if (!locked || locked.status !== "blocked" || locked.statusVersion !== input.ownBlock.statusVersion
    || locked.assigneeAgentId !== input.agentId || locked.executionRunId || locked.checkoutRunId) return false;
  await (await import("./issues.js")).issueService(tx).update(input.issueId, { status: input.ownBlock.previousStatus }, tx);
  return true;
}

/**
 * Asked where a Retry is dispatched (heartbeat/run-control.ts, resumeTaskRetry), for the requests this file filed:
 * a task its owner has set to blocked since, or that waits for a blocker, must not start. The request stays kept,
 * and the task says why, once. A Retry a person filed is not concerned: it answers true.
 */
export async function pauseCutWorkRequestMayStart(db: Db, input: {
  companyId: string; agentId: string; issueId: string; retryRequestId: string; idempotencyKey: string | null;
  cutRunId: string; actorId: string; actorSource: string;
}) {
  if (!input.idempotencyKey?.startsWith(PAUSE_RESUME_RETRY_KEY_PREFIX)) return true;
  const [task] = await db.select({ status: issues.status }).from(issues).where(and(
    eq(issues.companyId, input.companyId), eq(issues.id, input.issueId)));
  const reason = task?.status === "blocked" ? "task_blocked"
    : !(await (await import("./issues.js")).issueService(db).getDependencyReadiness(input.issueId)).isDependencyReady
      ? "blocked_by_dependency" : null;
  if (!reason) return true;
  const readyOperationId = input.idempotencyKey.slice(PAUSE_RESUME_RETRY_KEY_PREFIX.length).split(":")[1] ?? null;
  await recordOnce(db, logActivity, { companyId: input.companyId, actorType: "system", actorId: PAUSE_RESUME_ACTOR_ID,
    agentId: input.agentId, action: PAUSE_CUT_WORK_KEPT, entityType: "issue", entityId: input.issueId,
    details: { interruptedRunId: input.cutRunId, readyOperationId, resumedByUserId: input.actorId,
      actorSource: input.actorSource, retryRequestId: input.retryRequestId, reason } }).catch(error =>
    logger.error({ err: error, companyId: input.companyId, issueId: input.issueId, requestId: input.retryRequestId, reason },
      "a request that continues work a pause cut is kept back, but its record on the task could not be written"));
  return false;
}

/** A kept request says so on its task once it has waited this long for the proof that the cut run stopped. */
export const PAUSE_CUT_WORK_STILL_WAITING_AFTER_MS = 30 * 60_000;

/**
 * Asked where a kept Retry is looked at again (heartbeat/run-control.ts, resumeTaskRetry; the deferred-receipt work
 * looks at every kept request about every thirty seconds): the request this file filed did not start, and the gate
 * still waits for the proof that the cut run stopped. Past thirty minutes the task gets ONE note that says what is
 * awaited, so that a continuation that does not come is not silent.
 */
export async function notePauseCutWorkStillWaiting(db: Db, input: {
  companyId: string; agentId: string; issueId: string; retryRequestId: string; idempotencyKey: string | null;
  cutRunId: string; actorId: string; actorSource: string; now?: Date;
}) {
  if (!input.idempotencyKey?.startsWith(PAUSE_RESUME_RETRY_KEY_PREFIX)) return false;
  const [wake] = await db.select({ status: agentWakeupRequests.status, createdAt: agentWakeupRequests.createdAt,
    payload: agentWakeupRequests.payload }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.id, input.retryRequestId)));
  const waitRecord = record(record(wake?.payload).executionWait);
  const wait = waitRecord.reason;
  if (wake?.status !== "deferred_issue_execution" || typeof wait !== "string" || !STOP_NOT_PROVEN_WAITS.has(wait)) return false;
  if ((input.now ?? new Date()).getTime() - wake.createdAt.getTime() < PAUSE_CUT_WORK_STILL_WAITING_AFTER_MS) return false;
  const readyOperationId = input.idempotencyKey.slice(PAUSE_RESUME_RETRY_KEY_PREFIX.length).split(":")[1] ?? null;
  const first = await recordOnce(db, logActivity, { companyId: input.companyId, actorType: "system", actorId: PAUSE_RESUME_ACTOR_ID,
    agentId: input.agentId, action: PAUSE_CUT_WORK_KEPT, entityType: "issue", entityId: input.issueId,
    details: { interruptedRunId: input.cutRunId, readyOperationId, resumedByUserId: input.actorId, actorSource: input.actorSource,
      retryRequestId: input.retryRequestId, reason: "still_waiting_for_stop_proof", wait } });
  if (!first) return false;
  const message = typeof waitRecord.message === "string" ? ` (${waitRecord.message})` : "";
  await (await import("./issues.js")).issueService(db).addComment(input.issueId,
    `The work a pause cut on this task has not started again yet. Paperclip has waited for more than 30 minutes for proof that the previous run \`${input.cutRunId}\` stopped: \`${wait}\`${message}. The request is kept and starts by itself once that is proven; nothing was lost. If it does not clear, inspect that run and its machine.`,
    {}, { authorType: "system" });
  return true;
}

/**
 * The run of a Retry this file filed has been created: say so on the task. Called where the Retry is dispatched
 * (heartbeat/run-control.ts, resumeTaskRetry), so a request that was kept and starts later is recorded too.
 */
export async function recordPauseCutWorkContinued(db: Db, input: {
  companyId: string; agentId: string; issueId: string; retryRequestId: string; idempotencyKey: string | null;
  cutRunId: string; actorId: string; actorSource: string; continuationRunId: string;
}) {
  if (!input.idempotencyKey?.startsWith(PAUSE_RESUME_RETRY_KEY_PREFIX)) return false;
  const [cutRunId, readyOperationId] = input.idempotencyKey.slice(PAUSE_RESUME_RETRY_KEY_PREFIX.length).split(":");
  if (cutRunId !== input.cutRunId) return false;
  const [recorded] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, input.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, input.issueId),
    eq(activityLog.action, PAUSE_CUT_WORK_CONTINUED),
    sql`${activityLog.details}->>'retryRequestId' = ${input.retryRequestId}`)).limit(1);
  if (recorded) return false;
  await logActivity(db, { companyId: input.companyId, actorType: "system", actorId: PAUSE_RESUME_ACTOR_ID,
    agentId: input.agentId, action: PAUSE_CUT_WORK_CONTINUED, entityType: "issue", entityId: input.issueId,
    details: { interruptedRunId: input.cutRunId, readyOperationId: readyOperationId ?? null,
      resumedByUserId: input.actorId, actorSource: input.actorSource, retryRequestId: input.retryRequestId,
      continuationRunId: input.continuationRunId } });
  return true;
}
