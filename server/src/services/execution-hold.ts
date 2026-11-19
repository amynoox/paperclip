import { and, eq, inArray } from "drizzle-orm";
import { issueRecoveryActions, type Db } from "@paperclipai/db";
import { executionBlockerPredicate, getExecutionBlocker, listExecutionBlockersForIssues } from "./execution-blocker.js";

/**
 * STUDIO-0071: the recovery action that holds a task's execution, listed in the task's response.
 *
 * Production, 19 Nov 2026: two runs cut by a pause each left a hold that was settled `resolved` with
 * `automaticRecovery.replay = "blocked"`. Such a hold still blocks every execution of the task
 * (executionBlockerPredicate) but is no longer an active action: `activeRecoveryAction` was null, the task lists
 * showed nothing and the task stayed `todo` while its wakes waited.
 *
 * The field is read from getExecutionBlocker, the function admission itself asks, so it can neither say "held" nor
 * "free" differently from admission. `activeRecoveryAction` is left alone: it also decides who may change the task.
 */
export type ExecutionHold = {
  recoveryActionId: string;
  cause: string;
  runId: string | null;
  /** What to do to release the hold, as admission states it. */
  nextAction: string;
  /** False when the hold is not the task's active recovery action: nothing else lists it. */
  listedAsActiveAction: boolean;
};

type ExecutionBlocker = Awaited<ReturnType<typeof getExecutionBlocker>>;

export function executionHoldOf(blocker: ExecutionBlocker, activeRecoveryActionId: string | null | undefined): ExecutionHold | null {
  // A hold without a recovery action is a process or a lease still held by the previous run: it ends by itself.
  if (!blocker?.recoveryActionId) return null;
  return { recoveryActionId: blocker.recoveryActionId, cause: blocker.cause, runId: blocker.runId ?? null,
    nextAction: blocker.nextAction, listedAsActiveAction: blocker.recoveryActionId === activeRecoveryActionId };
}

/**
 * The holds of a list of tasks. One grouped read finds the tasks that have a recovery action able to hold execution;
 * they are then confirmed together by listExecutionBlockersForIssues, the batched read getExecutionBlocker itself
 * delegates to, so the list never states a rule of its own.
 */
export async function listExecutionHolds(db: Db, companyId: string, issueIds: string[],
  activeRecoveryActionId: (issueId: string) => string | null | undefined): Promise<Map<string, ExecutionHold>> {
  const holds = new Map<string, ExecutionHold>();
  const ids = [...new Set(issueIds)];
  if (!ids.length) return holds;
  const candidates = await db.selectDistinct({ issueId: issueRecoveryActions.sourceIssueId }).from(issueRecoveryActions)
    .where(and(eq(issueRecoveryActions.companyId, companyId), inArray(issueRecoveryActions.sourceIssueId, ids),
      executionBlockerPredicate()));
  if (!candidates.length) return holds;
  const blockers = await listExecutionBlockersForIssues(db, companyId, candidates.map(({ issueId }) => issueId));
  for (const { issueId } of candidates) {
    const hold = executionHoldOf(blockers.get(issueId) ?? null, activeRecoveryActionId(issueId));
    if (hold) holds.set(issueId, hold);
  }
  return holds;
}
