import { agentWakeupRequests, heartbeatRuns, issueThreadInteractions, issues, nativeRunFinalizations } from "@paperclipai/db";
import { and, inArray, isNull, sql } from "drizzle-orm";
import { visibleIssueCondition } from "../issue-visibility.js";

/**
 * SQL conditions on a task's issue monitor, shared by the heartbeat scheduler
 * (scheduling.ts) and the assigned-work sweep (recovery/assigned-work-sweep.ts).
 */

/** No native run of the task's monitor is live or still finalizing. */
export function noActiveNativeMonitorRun() {
  return sql`not exists (select 1 from ${heartbeatRuns} monitor_run
    where monitor_run.company_id = ${issues.companyId}
      and monitor_run.native_issue_id = ${issues.id}
      and monitor_run.runtime_mode = 'native'
      and (monitor_run.status in ('queued', 'running', 'scheduled_retry')
        or exists (select 1 from ${nativeRunFinalizations} monitor_finalization
          where monitor_finalization.company_id = monitor_run.company_id
            and monitor_finalization.run_id = monitor_run.id
            and monitor_finalization.phase not in ('committed', 'terminal_failure'))))`;
}

/**
 * STUDIO-0049: a monitor whose last allowed check was triggered, or whose
 * timeout has passed, with no check left. The scheduler settles it (it wakes
 * the owner with the monitor's context, then clears it and says so on the
 * task); a wake that cannot be admitted is tried again on a later tick.
 */
export const EXHAUSTED_MONITOR_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Past 24 h without an admitted wake, the monitor is ended once with a note
// that its owner could not be woken; older states (reopened tasks) are left.
export const EXPIRED_MONITOR_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A held wake is tried again at most this often per task. */
export const EXHAUSTED_MONITOR_RETRY_MS = 15 * 60 * 1000;

export function exhaustedIssueMonitorCondition(now: Date, window: "fresh" | "expired" = "fresh") {
  const freshFrom = new Date(now.getTime() - EXHAUSTED_MONITOR_MAX_AGE_MS).toISOString();
  const oldest = window === "fresh" ? freshFrom : new Date(now.getTime() - EXPIRED_MONITOR_MAX_AGE_MS).toISOString();
  const newest = window === "fresh" ? now.toISOString() : freshFrom;
  const timeoutAt = sql`(${issues.executionState} -> 'monitor' ->> 'timeoutAt')::timestamptz`;
  return and(
    sql`${issues.monitorNextCheckAt} is null`,
    sql`${issues.monitorLastTriggeredAt} is not null`,
    sql`(${issues.executionPolicy} -> 'monitor') is null`,
    sql`${issues.executionState} -> 'monitor' ->> 'status' = 'triggered'`,
    // A fresh exhaustion only: an old triggered state survives closing,
    // reopening and reassignment, and must not wake anyone later.
    sql`(
      (jsonb_typeof(${issues.executionState} -> 'monitor' -> 'maxAttempts') = 'number'
        and ${issues.monitorAttemptCount} >= (${issues.executionState} -> 'monitor' ->> 'maxAttempts')::int
        and ${issues.monitorLastTriggeredAt} > ${oldest}::timestamptz
        and ${issues.monitorLastTriggeredAt} <= ${newest}::timestamptz)
      or (jsonb_typeof(${issues.executionState} -> 'monitor' -> 'timeoutAt') = 'string'
        and ${timeoutAt} <= ${newest}::timestamptz and ${timeoutAt} > ${oldest}::timestamptz))`,
    // The current assignee received the last check of this monitor: the
    // latest check wake of the task (inserted during the tick that set
    // lastTriggeredAt, possibly late in a slow tick) went to that agent.
    sql`(select last_check.agent_id from ${agentWakeupRequests} last_check
      where last_check.company_id = ${issues.companyId}
        and last_check.payload ->> 'issueId' = ${issues.id}::text
        and last_check.idempotency_key like 'issue-monitor:' || ${issues.id}::text || ':%'
        and last_check.requested_at <= ${issues.monitorLastTriggeredAt} + interval '15 minutes'
      order by last_check.requested_at desc limit 1) = ${issues.assigneeAgentId}`,
    isNull(issues.assigneeUserId),
    sql`${issues.assigneeAgentId} is not null`,
    inArray(issues.status, ["in_progress", "in_review"]),
    visibleIssueCondition(),
  );
}

/** Nothing is running or waiting on the task: no live run, hold or open question. */
export function exhaustedIssueMonitorIdleCondition() {
  return and(
    noActiveNativeMonitorRun(),
    sql`${issues.executionRunId} is null`,
    sql`${issues.checkoutRunId} is null`,
    sql`not exists (select 1 from ${heartbeatRuns} live_run
      where live_run.company_id = ${issues.companyId}
        and (live_run.issue_id = ${issues.id} or live_run.native_issue_id = ${issues.id}
          or live_run.context_snapshot ->> 'issueId' = ${issues.id}::text
          or live_run.context_snapshot ->> 'taskId' = ${issues.id}::text)
        and live_run.status in ('queued', 'running', 'scheduled_retry'))`,
    sql`not exists (select 1 from ${agentWakeupRequests} deferred_wake
      where deferred_wake.company_id = ${issues.companyId}
        and deferred_wake.payload ->> 'issueId' = ${issues.id}::text
        and deferred_wake.status = 'deferred_issue_execution')`,
    sql`not exists (select 1 from issue_recovery_actions open_recovery
      where open_recovery.company_id = ${issues.companyId}
        and open_recovery.source_issue_id = ${issues.id}
        and open_recovery.status in ('active', 'escalated'))`,
    sql`not exists (select 1 from ${issueThreadInteractions} pending_question
      where pending_question.company_id = ${issues.companyId}
        and pending_question.issue_id = ${issues.id}
        and pending_question.status = 'pending')`,
    sql`not exists (select 1 from issue_approvals linked join approvals pending_approval
        on pending_approval.id = linked.approval_id and pending_approval.company_id = linked.company_id
      where linked.company_id = ${issues.companyId} and linked.issue_id = ${issues.id}
        and pending_approval.status in ('pending', 'revision_requested'))`,
    // A review stage waiting on a person.
    sql`not (${issues.status} = 'in_review' and ${issues.executionState} ->> 'status' = 'pending'
      and ${issues.executionState} -> 'currentParticipant' ->> 'type' = 'user')`,
  );
}
