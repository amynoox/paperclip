import { registerTaskWatchdogWork } from "../task-watchdog-work.js";
import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { companies, issueRecoveryActions, issueRelations, issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES, type DeliveryQueue } from "../delivery-work-notifications.js";
import type { IssueRecoveryScope } from "../issue-recovery-notifications.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { recoveryActionSweepCondition } from "./blocker-stall-wakeups.js";

type Entry = { id: string; companyId: string; dueAt: number };
type Scope = { companyId: string; issueId: string; onDeferredDeadline: (at: number) => void };
const PAGE_SIZE = 100;

export function registerIssueRecoveryWork(
  db: Db,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  owner: {
    stranded(scope: Scope): Promise<unknown>;
    orphanBlockers(scope: { companyId: string }): Promise<unknown>;
    /** STUDIO-0128: what waits on a person (owner-attention.ts); gives back the next time worth a pass. */
    ownerAttention?(scope: { companyId: string }): Promise<number | null>;
    recoveryActions(scope: { companyId: string }): Promise<{ blockerStallWakeFailures?: number; blockerStallRetryAt?: number | null } | unknown>;
    dependencies(scope: Scope): Promise<{ enqueueFailed: number }>;
    locks(scope: Scope): Promise<unknown>;
    watchdogs(scope: { companyId: string; watchdogId: string; onDeferredDeadline: (at: number) => void }): Promise<{ incomplete: number }>;
    schedulingSuppressed(): Promise<boolean>;
  },
  canRun: () => boolean,
) {
  function register(queue: DeliveryQueue, statuses: string[] | null, check: (scope: Scope) => Promise<unknown>) {
    const cursors = new Map<string, string>();
    let enabled = false;
    return registerScopedDeadlineWork<Entry, IssueRecoveryScope>(coordinator, {
      queue,
      reconstructionIntervalMs: 30_000,
      beforePass: async () => { enabled = !(await owner.schedulingSuppressed()); },
      decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint) as IssueRecoveryScope,
      matches: (entry, scope) => !scope || (entry.companyId === scope.companyId && (!scope.issueId || entry.id === scope.issueId)),
      load: async scope => {
        const key = scope ? JSON.stringify([scope.companyId, scope.issueId]) : "*";
        if (!enabled) { cursors.delete(key); return []; }
        const cursor = cursors.get(key);
        const rows = await db.select({ id: issues.id, companyId: issues.companyId }).from(issues).where(and(
          scope ? eq(issues.companyId, scope.companyId) : undefined,
          scope?.issueId ? eq(issues.id, scope.issueId) : undefined,
          cursor ? gt(issues.id, cursor) : undefined,
          statuses ? inArray(issues.status, statuses) : or(isNotNull(issues.checkoutRunId), isNotNull(issues.executionRunId)),
          statuses ? isNull(issues.hiddenAt) : undefined,
          statuses ? isNull(issues.assigneeUserId) : undefined,
          statuses ? or(isNotNull(issues.assigneeAgentId), eq(issues.status, "in_review")) : undefined,
        )).orderBy(asc(issues.id)).limit(PAGE_SIZE);
        const complete = rows.length < PAGE_SIZE;
        if (complete) cursors.delete(key); else cursors.set(key, rows.at(-1)!.id);
        return { rows: rows.map(row => ({ ...row, dueAt: Date.now() })), complete };
      },
      check: async entry => {
        if (!enabled) return null;
        let next: number | null = null;
        await check({ companyId: entry.companyId, issueId: entry.id,
          onDeferredDeadline: at => { next = next === null ? at : Math.min(next, at); } });
        return next === null ? null : { ...entry, dueAt: next };
      },
    }, canRun);
  }
  function registerCompany(queue: DeliveryQueue, kind: "blockers" | "actions" | "owner", check: (scope: { companyId: string }) => Promise<number | null | void>) {
    const cursors = new Map<string, string>();
    let enabled = false;
    return registerScopedDeadlineWork<Entry, IssueRecoveryScope>(coordinator, {
      queue,
      reconstructionIntervalMs: 30_000,
      beforePass: async () => { enabled = !(await owner.schedulingSuppressed()); },
      decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint) as IssueRecoveryScope,
      matches: (entry, scope) => !scope || entry.companyId === scope.companyId,
      load: async scope => {
        const key = scope?.companyId ?? "*";
        if (!enabled) { cursors.delete(key); return []; }
        const cursor = cursors.get(key);
        const rows = kind === "owner"
          // STUDIO-0128: the companies with a pending card a role addressed to a person, or a task held by a person
          // (or by nobody in todo/backlog) that blocks an open task of a role.
          ? await db.select({ id: companies.id, companyId: companies.id }).from(companies).where(and(
              scope ? eq(companies.id, scope.companyId) : undefined,
              cursor ? gt(companies.id, cursor) : undefined,
              or(
                sql`exists (select 1 from ${issueThreadInteractions} card where card.company_id = ${companies.id}
                  and card.status = 'pending' and card.kind in ('ask_user_questions', 'request_confirmation')
                  and card.created_by_agent_id is not null and card.addressee_agent_id is null)`,
                sql`exists (select 1 from ${issues} held inner join ${issueRelations} r
                  on r.company_id = held.company_id and r.issue_id = held.id and r.type = 'blocks'
                  inner join ${issues} dependent on dependent.id = r.related_issue_id and dependent.company_id = r.company_id
                  where held.company_id = ${companies.id} and held.status not in ('done', 'cancelled') and held.hidden_at is null
                  and (held.assignee_user_id is not null or (held.assignee_agent_id is null and held.status in ('todo', 'backlog')))
                  and dependent.status not in ('done', 'cancelled') and dependent.hidden_at is null
                  and dependent.assignee_agent_id is not null)`,
              ),
            )).orderBy(asc(companies.id)).limit(PAGE_SIZE)
          : kind === "actions"
          ? await db.selectDistinct({ id: issueRecoveryActions.companyId, companyId: issueRecoveryActions.companyId })
            .from(issueRecoveryActions).where(and(recoveryActionSweepCondition(),
              scope ? eq(issueRecoveryActions.companyId, scope.companyId) : undefined,
              cursor ? gt(issueRecoveryActions.companyId, cursor) : undefined))
            .orderBy(asc(issueRecoveryActions.companyId)).limit(PAGE_SIZE)
          : await db.selectDistinct({ id: issues.companyId, companyId: issues.companyId }).from(issues).where(and(
              inArray(issues.status, ["todo", "blocked"]), isNull(issues.assigneeAgentId), isNull(issues.assigneeUserId),
              isNotNull(issues.createdByAgentId),
              scope ? eq(issues.companyId, scope.companyId) : undefined,
              cursor ? gt(issues.companyId, cursor) : undefined,
              sql`exists (select 1 from ${issueRelations} r inner join ${issues} dependent
                on dependent.id = r.related_issue_id and dependent.company_id = r.company_id
                where r.company_id = ${issues.companyId} and r.issue_id = ${issues.id}
                and r.type = 'blocks' and dependent.status not in ('done', 'cancelled'))`,
            )).orderBy(asc(issues.companyId)).limit(PAGE_SIZE);
        const complete = rows.length < PAGE_SIZE;
        if (complete) cursors.delete(key); else cursors.set(key, rows.at(-1)!.id);
        return { rows: rows.map(row => ({ ...row, dueAt: Date.now() })), complete };
      },
      check: async entry => {
        if (!enabled) return null;
        const next = await check({ companyId: entry.companyId });
        return typeof next === "number" ? { ...entry, dueAt: next } : null;
      },
    }, canRun);
  }
  const assignments = register(DELIVERY_QUEUES.strandedAssignments, ["todo", "in_progress", "in_review"], owner.stranded);
  const orphanBlockers = registerCompany(DELIVERY_QUEUES.orphanBlockers, "blockers", async scope => { await owner.orphanBlockers(scope); });
  const ownerAttentionCheck = owner.ownerAttention?.bind(owner);
  const ownerAttention = ownerAttentionCheck
    ? registerCompany(DELIVERY_QUEUES.ownerAttention, "owner", scope => ownerAttentionCheck(scope)) : null;
  const recoveryActions = registerCompany(DELIVERY_QUEUES.activeRecoveryActions, "actions", async scope => {
    const result = await owner.recoveryActions(scope);
    // A stall wake that failed to enqueue must be retried, not dropped with the entry.
    const failures = result && typeof result === "object" && "blockerStallWakeFailures" in result
      ? Number(result.blockerStallWakeFailures) : 0;
    if (failures > 0) throw new Error("Blocker stall wake remains undelivered");
    // A stall held back because the agent takes no wakes is checked again later.
    const retryAt = result && typeof result === "object" && "blockerStallRetryAt" in result ? result.blockerStallRetryAt : null;
    return typeof retryAt === "number" ? retryAt : null;
  });
  const dependencies = register(DELIVERY_QUEUES.resolvedDependencies, ["blocked"], async scope => {
    const result = await owner.dependencies(scope);
    if (result.enqueueFailed > 0) throw new Error("Resolved dependency wake remains undelivered");
  });
  const locks = register(DELIVERY_QUEUES.staleIssueLocks, null, owner.locks);
  const watchdogs = registerTaskWatchdogWork(db, coordinator, {
    reconcile: owner.watchdogs, enabled: async () => !(await owner.schedulingSuppressed()),
  }, canRun);
  const workers = [assignments, orphanBlockers, ...(ownerAttention ? [ownerAttention] : []), recoveryActions, dependencies, locks, watchdogs];
  return { watchdogs, assignments, ready: Promise.all(workers.map(worker => worker.ready)),
    wake() { for (const worker of workers) worker.invalidate(); },
    async stop() { await Promise.all(workers.map(worker => worker.stop())); } };
}
