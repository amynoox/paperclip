// STUDIO-0089, STUDIO-0121: the blocked tasks the official dependency queue leaves out, reviewed once per company and
// notice.
//
// The official release checks a blocked task only when it has blockers and all of them are done (recovery/work.ts,
// resolvedDependencyCandidate), and that queue stays as it is. Our pieces also act on the others: a blocked task with
// no blocker, with an open one, or left with cancelled ones only. This review takes those, for:
// - a question between roles left without an answer on the task (unanswered-agent-question.ts);
// - a held comment to hand over when no open blocker is left (held-comment-handover-backstop.ts);
// - the role to wake when nothing moves the blocking tree (blocker-attention-wakes.ts), for the company as a whole.
// The first two look at one task: a task is in one queue at a time, the review excludes the dependency queue's tasks,
// whose own check runs the same two pieces before its wake. The third evaluates every blocked task of the company
// together, and is run from here only.
//
// Cadence: a company queue (recovery/work.ts, DELIVERY_QUEUES.blockedTaskReview), woken by every recovery notice of the
// company, at most every 30 s, at boot, and at the earliest deadline the pieces give back.
// Cost: one indexed read of the company's blocked tasks per review, which keeps only those a piece can act on (a
// pending card between roles, or a hold trace with no open blocker); a company with thousands of tasks has a handful.
// The blocking trees are evaluated at most every five minutes (its own pacing), 500 blocked tasks at a time.
import { and, asc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { issueRelations, issues, type Db } from "@paperclipai/db";
import { heldHandoverTraceExists } from "./held-comment-handover-backstop.js";
import { pendingAgentQuestionExists } from "./unanswered-agent-question.js";
import { resolvedDependencyCandidate } from "./work.js";

const PAGE_SIZE = 100;

type TaskPass = (scope: { companyId: string; issueId: string; onDeferredDeadline: (at: number) => void }) => Promise<unknown>;

/** The company's blocked tasks of a role, outside the dependency queue, that one of the per-task pieces can act on. */
export function listBlockedTasksToReview(db: Db, input: { companyId: string; after?: string | null; limit?: number; now?: Date }) {
  const openBlocker = sql`exists (select 1 from ${issueRelations} r inner join ${issues} blocker
    on blocker.id = r.issue_id and blocker.company_id = r.company_id
    where r.company_id = ${issues.companyId} and r.related_issue_id = ${issues.id}
      and r.type = 'blocks' and blocker.status not in ('done', 'cancelled') offset 0)`;
  return db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, input.companyId), eq(issues.status, "blocked"), isNull(issues.hiddenAt),
    isNotNull(issues.assigneeAgentId), isNull(issues.assigneeUserId),
    input.after ? gt(issues.id, input.after) : undefined,
    sql`not (${resolvedDependencyCandidate})`,
    or(pendingAgentQuestionExists(input.now ?? new Date()), and(sql`not ${openBlocker}`, heldHandoverTraceExists)),
  )).orderBy(asc(issues.id)).limit(input.limit ?? PAGE_SIZE);
}

/** One review of a company; gives back the next time it is worth another one, or null. */
export async function reviewBlockedTasks(db: Db, passes: {
  /** The per-task pieces, in order; each logs its own failure and never throws. */
  tasks: TaskPass[];
  /** The company-wide piece (STUDIO-0121); gives back its next time worth a pass, and never throws. */
  company: (scope: { companyId: string }) => Promise<number | null>;
}, scope: { companyId: string }): Promise<number | null> {
  let next: number | null = null;
  const onDeferredDeadline = (at: number) => { next = next === null ? at : Math.min(next, at); };
  for (let after: string | null = null; ;) {
    const page: Array<{ id: string }> = await listBlockedTasksToReview(db, { companyId: scope.companyId, after });
    for (const { id: issueId } of page) {
      for (const pass of passes.tasks) await pass({ companyId: scope.companyId, issueId, onDeferredDeadline });
    }
    if (page.length < PAGE_SIZE) break;
    after = page.at(-1)!.id;
  }
  const companyNext = await passes.company(scope);
  if (companyNext !== null) onDeferredDeadline(companyNext);
  return next;
}
