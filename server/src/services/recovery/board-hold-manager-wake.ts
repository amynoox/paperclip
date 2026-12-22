// STUDIO-0083: when the direct manager of a role is woken on a ticket blocked with a Board action.
//
// A hold only the Board can settle wakes the manager at once. So does a hold the assigned-work sweep cannot take
// whatever its cause: the assignee is terminated, awaits approval or has a broken reporting chain, or the company's
// budget is stopped. A hold whose cause is temporary is otherwise continued by the server itself
// (stranded-hold-continuation.ts, assigned-work-sweep.ts): the Board is not needed, so nobody is woken
// and no notice is written. That wake is then owed, and the hold says so (`evidence.managerWake`). It is given once,
// at the moment the automatic continuation did not succeed and the ticket is still blocked:
// - the relaunch ran, failed, and the ticket is blocked again (decideManagerWakeAtBlock);
// - the relaunch could not start, or the ticket's allowance of automatic continuations is used up
//   (wakeManagerAfterFailedContinuation, asked by the assigned-work sweep);
// - the server no longer continues the hold: its run is too old, the ticket changed assignee, or the assignee or the
//   company's budget no longer lets the sweep take it
//   (wakeManagersOfHoldsNoLongerContinued, in the pass over the active holds). A relaunch that must wait puts the block
//   back after its hold was settled: that hold is followed there too, for as long as the ticket stays under that block.
import { and, desc, eq, gt, inArray, isNull, lte, ne, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { agents, companies, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { evaluateAgentAddressabilityFromDb } from "../agent-invokability.js";
import { wakeManagerOfBlockedIssue, type ManagerHandoverWakeup } from "./manager-handover.js";
import { STRANDED_KIND, strandedHoldAgesOutAt, strandedHoldContinuesAutomatically, type StrandedHoldRun } from "./stranded-hold-continuation.js";

/** `owed`: not woken, the server continues the ticket. `given`: the wake of this block was decided. */
const MANAGER_WAKE_KEY = "managerWake";
type ManagerWakeState = "owed" | "given";
const ACTIVE_HOLD_STATUSES = ["active", "escalated"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const managerWakeState = sql<string | null>`${issueRecoveryActions.evidence}->>${sql.raw(`'${MANAGER_WAKE_KEY}'`)}`;

async function writeManagerWake(db: Pick<Db, "update">, holdId: string, state: ManagerWakeState, from?: ManagerWakeState) {
  const [written] = await db.update(issueRecoveryActions)
    .set({ evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({ [MANAGER_WAKE_KEY]: state })}::jsonb` })
    .where(and(eq(issueRecoveryActions.id, holdId), from ? sql`${managerWakeState} = ${from}` : undefined))
    .returning({ id: issueRecoveryActions.id });
  return Boolean(written);
}

/** The run a hold was written for, with what decides whether the server continues it. */
async function readHoldRun(db: Pick<Db, "select">, companyId: string, evidence: Record<string, unknown>) {
  const runId = evidence.latestRunId;
  if (typeof runId !== "string" || !UUID_RE.test(runId)) return null;
  const [run] = await db.select({
    id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode,
    error: heartbeatRuns.error, finishedAt: heartbeatRuns.finishedAt, retryOfRunId: heartbeatRuns.retryOfRunId,
    scheduledRetryReason: heartbeatRuns.scheduledRetryReason, contextSnapshot: heartbeatRuns.contextSnapshot,
    runnerProfileJson: heartbeatRuns.runnerProfileJson,
    executionRecovery: sql<StrandedHoldRun["executionRecovery"]>`${heartbeatRuns.resultJson}->'executionRecovery'`,
    providerFailureProvider: sql<string | null>`${heartbeatRuns.resultJson}->'providerFailure'->>'provider'`,
  }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
  return run ?? null;
}

/**
 * Whether the server continues the ticket of `hold` by itself: the hold allows it, and the assigned-work sweep can take
 * the ticket. The sweep passes over an assignee that cannot run and a company stopped by its budget. A paused assignee
 * is only a wait: its ticket is continued once it resumes, so it is judged as it will be then.
 */
async function serverContinuesHold(db: Pick<Db, "select" | "execute">, hold: { companyId: string; kind: string; ownerType: string },
  run: StrandedHoldRun | null, assigneeAgentId: string | null, now: Date): Promise<boolean> {
  if (!assigneeAgentId || !strandedHoldContinuesAutomatically(hold, run, assigneeAgentId, now)) return false;
  const [company] = await db.select({ pauseReason: companies.pauseReason }).from(companies).where(eq(companies.id, hold.companyId));
  if (company?.pauseReason === "budget" || company?.pauseReason === "budget_exceeded") return false;
  const [assignee] = await db.select({ id: agents.id, companyId: agents.companyId, name: agents.name, reportsTo: agents.reportsTo,
    status: agents.status }).from(agents).where(and(eq(agents.companyId, hold.companyId), eq(agents.id, assigneeAgentId)));
  return (await evaluateAgentAddressabilityFromDb(db as Db, assignee)).invokable;
}

/**
 * The ticket has just been blocked under `hold`, in the caller's transaction. Returns the wake to give after the
 * commit, or null: nothing is owed, or the server continues the ticket by itself.
 */
export async function decideManagerWakeAtBlock(tx: Pick<Db, "select" | "update" | "execute">, input: {
  hold: { id: string; companyId: string; sourceIssueId: string; kind: string; ownerType: string; attemptCount: number; evidence: Record<string, unknown> };
  assigneeAgentId: string | null;
  now?: Date;
}): Promise<{ afterContinuation: boolean } | null> {
  const { hold } = input;
  const owed = hold.evidence[MANAGER_WAKE_KEY] === "owed";
  if (hold.ownerType !== "board" || (hold.attemptCount !== 1 && !owed)) return null;
  const run = await readHoldRun(tx, hold.companyId, hold.evidence);
  if (!await serverContinuesHold(tx, hold, run, input.assigneeAgentId, input.now ?? new Date())) {
    if (owed) await writeManagerWake(tx, hold.id, "given");
    return { afterContinuation: false };
  }
  if (owed) return null;
  const failed = await failedContinuationBefore(tx, hold);
  await writeManagerWake(tx, hold.id, failed ? "given" : "owed");
  return failed === "owed" ? { afterContinuation: true } : null;
}

/** Whether a run of the ticket succeeded since its hold was settled: that hold is over, and says nothing of a new block. */
async function ticketSucceededSince(db: Pick<Db, "select">, companyId: string, issueId: string, since: Date): Promise<boolean> {
  const [succeeded] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "succeeded"),
    or(eq(heartbeatRuns.issueId, issueId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`),
    sql`${heartbeatRuns.createdAt} >= ${since.toISOString()}::timestamptz`,
  )).limit(1);
  return Boolean(succeeded);
}

/**
 * What the manager was told of the ticket's previous hold, when the server continued the ticket from that hold and no
 * run of the ticket succeeded since: the new block is the failure of that continuation.
 */
async function failedContinuationBefore(tx: Pick<Db, "select">, hold: { id: string; companyId: string; sourceIssueId: string }):
  Promise<ManagerWakeState | null> {
  const [previous] = await tx.select({
    status: issueRecoveryActions.status, ownerType: issueRecoveryActions.ownerType, resolvedAt: issueRecoveryActions.resolvedAt,
    managerWake: managerWakeState,
  }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, hold.companyId), eq(issueRecoveryActions.sourceIssueId, hold.sourceIssueId),
    eq(issueRecoveryActions.kind, STRANDED_KIND), ne(issueRecoveryActions.id, hold.id),
  )).orderBy(desc(issueRecoveryActions.createdAt), desc(issueRecoveryActions.id)).limit(1);
  // A hold the server settled to continue the ticket is resolved and handed to the system.
  if (previous?.status !== "resolved" || previous.ownerType !== "system" || !previous.resolvedAt) return null;
  if (previous.managerWake !== "owed" && previous.managerWake !== "given") return null;
  return await ticketSucceededSince(tx, hold.companyId, hold.sourceIssueId, previous.resolvedAt) ? null : previous.managerWake;
}

/**
 * Gives the wake owed on the ticket's latest hold, once, if the ticket is still blocked. A settled hold the ticket got
 * past owes nothing any more: a later block is another matter, and its notice would name a cause that is gone.
 */
export async function wakeManagerAfterFailedContinuation(db: Db, deps: { enqueueWakeup: ManagerHandoverWakeup },
  scope: { companyId: string; issueId: string }): Promise<boolean> {
  const taken = await db.transaction(async (tx) => {
    const [issue] = await tx.select({ id: issues.id, companyId: issues.companyId, status: issues.status, assigneeAgentId: issues.assigneeAgentId })
      .from(issues).where(and(eq(issues.companyId, scope.companyId), eq(issues.id, scope.issueId))).for("update");
    if (issue?.status !== "blocked") return null;
    const [hold] = await tx.select({ id: issueRecoveryActions.id, cause: issueRecoveryActions.cause, evidence: issueRecoveryActions.evidence,
      resolvedAt: issueRecoveryActions.resolvedAt })
      .from(issueRecoveryActions).where(and(eq(issueRecoveryActions.companyId, scope.companyId),
        eq(issueRecoveryActions.sourceIssueId, scope.issueId), eq(issueRecoveryActions.kind, STRANDED_KIND)))
      .orderBy(desc(issueRecoveryActions.createdAt), desc(issueRecoveryActions.id)).limit(1);
    if (!hold || (hold.resolvedAt && await ticketSucceededSince(tx, scope.companyId, scope.issueId, hold.resolvedAt))) return null;
    if (!await writeManagerWake(tx, hold.id, "given", "owed")) return null;
    return { issue, hold, run: await readHoldRun(tx, scope.companyId, hold.evidence) };
  });
  if (!taken) return false;
  await wakeManagerOfBlockedIssue(db, deps, {
    issue: taken.issue, recoveryActionId: taken.hold.id, cause: taken.hold.cause, sourceRun: taken.run, afterContinuation: true,
  }).catch((error: unknown) => {
    logger.warn({ err: error, issueId: scope.issueId, recoveryActionId: taken.hold.id },
      "the automatic continuation of a blocked ticket failed but its manager could not be woken");
  });
  return true;
}

/**
 * Holds the server was to continue and no longer does. `retryAt`: when the next one grows too old. Besides the active
 * holds, it reads the ticket's latest hold when the sweep settled it to continue the ticket and then put the block back
 * to wait (assigned-work-sweep.ts, revertRestoredBlock): the block kept its own time, which is before that settlement.
 */
export async function wakeManagersOfHoldsNoLongerContinued(db: Db, deps: { enqueueWakeup: ManagerHandoverWakeup },
  scope: { companyId?: string } = {}, now = new Date()): Promise<{ woken: number; retryAt: number | null }> {
  const newer = alias(issueRecoveryActions, "newer_hold");
  const rows = await db.select({
    companyId: issueRecoveryActions.companyId, issueId: issues.id, assigneeAgentId: issues.assigneeAgentId,
    kind: issueRecoveryActions.kind, evidence: issueRecoveryActions.evidence,
  }).from(issueRecoveryActions)
    .innerJoin(issues, and(eq(issues.companyId, issueRecoveryActions.companyId), eq(issues.id, issueRecoveryActions.sourceIssueId)))
    .where(and(
      scope.companyId ? eq(issueRecoveryActions.companyId, scope.companyId) : undefined,
      eq(issueRecoveryActions.kind, STRANDED_KIND), eq(issues.status, "blocked"), sql`${managerWakeState} = 'owed'`,
      or(
        and(eq(issueRecoveryActions.ownerType, "board"), inArray(issueRecoveryActions.status, ACTIVE_HOLD_STATUSES)),
        and(
          eq(issueRecoveryActions.ownerType, "system"), eq(issueRecoveryActions.status, "resolved"),
          or(isNull(issues.blockedTransitionAt), lte(issues.blockedTransitionAt, issueRecoveryActions.resolvedAt)),
          notExists(db.select({ id: newer.id }).from(newer).where(and(
            eq(newer.companyId, issueRecoveryActions.companyId), eq(newer.sourceIssueId, issueRecoveryActions.sourceIssueId),
            eq(newer.kind, STRANDED_KIND), or(gt(newer.createdAt, issueRecoveryActions.createdAt),
              and(eq(newer.createdAt, issueRecoveryActions.createdAt), gt(newer.id, issueRecoveryActions.id))),
          ))),
        ),
      ),
    ));
  let woken = 0;
  let retryAt: number | null = null;
  for (const row of rows) {
    const run = await readHoldRun(db, row.companyId, row.evidence);
    // A settled hold is judged as the Board hold it was.
    if (run && await serverContinuesHold(db, { ...row, ownerType: "board" }, run, row.assigneeAgentId, now)) {
      const agesOutAt = strandedHoldAgesOutAt(run)!.getTime() + 1_000;
      retryAt = retryAt === null ? agesOutAt : Math.min(retryAt, agesOutAt);
    } else if (await wakeManagerAfterFailedContinuation(db, deps, { companyId: row.companyId, issueId: row.issueId })) {
      woken += 1;
    }
  }
  return { woken, retryAt };
}
