import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, heartbeatRuns, issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { isNonAssigneeWorkspaceBusyRetry } from "../../modules/run-dispatch/index.js";
import { persistActivity } from "../activity-log.js";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { agentFollowsChain, isAiFallbackLimitStop } from "../ai-fallback-chain.js";
import { AI_FALLBACK_USAGE_TTL_MS, HELD_ACCOUNT_READ_EVERY_MS } from "../ai-fallback-usage.js";
import { budgetService } from "../budgets.js";
import { parseIssueExecutionState } from "../issue-execution-policy.js";
import { issueThreadInteractionAttentionAgentAllowed } from "../issue-thread-interaction-resolution.js";
import { issueTreeControlService } from "../issue-tree-control.js";
import {
  cardWake, UNANSWERED_QUESTION_ACTOR_ID, UNANSWERED_QUESTION_WAKE_REPLAYED_ACTION, type UnansweredQuestionWake,
} from "../recovery/unanswered-agent-question.js";

/**
 * STUDIO-0205: a card addressed to a role on a task that is another role's.
 * When the accounts of that role stop its run, the run gets no retry: a retry
 * belongs to the role the task is given to, and one that waits for days would
 * keep that role's own work back. The card itself is what waits: it stays
 * pending, and the pass that judges held work (held-account-recheck.ts) sends
 * its wake again once a step of the chain can be used.
 */

export type HeldCard = {
  card: typeof issueThreadInteractions.$inferSelect;
  agent: typeof agents.$inferSelect;
  projectId: string | null;
  /** The last run of the addressee for this card: its accounts stopped it. */
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "status" | "errorCode" | "error" | "resultJson" | "contextSnapshot" | "responsibleUserId" | "createdAt" | "finishedAt">;
  /** The last request to wake the addressee for this card, a live one first. */
  request: { status: string; requestedAt: Date } | null;
};

export const HELD_CARD_WAKE_SOURCE = "issue.interaction.replayed_after_limit";
const REPLAYS_KEY = "heldCardReplays";
const LIVE_WAKES = ["queued", "deferred_issue_execution", "claimed"];
/** A request that ended without starting a run. */
const REFUSED_WAKES = ["skipped", "cancelled", "failed"];
/** For one role at one pass: cards left by a long limit do not all start together on the allowance that has just come back. */
export const HELD_CARDS_PER_PASS = 2;
/** A run that never started, dropped because the task went to another role: the run before it says why the card waits. */
const DROPPED_WITH_THE_TASK = ["issue_reassigned", "lock_released_on_reassignment"];
/** The end of a run and of its request are written one after the other. */
const SETTLING_MS = 60_000;
const SETTLED_AGAIN_MS = 2_000;
/** Older than any limit a provider announces: such a card is told to the owner by another piece. */
const HELD_CARD_MAX_AGE_MS = 31 * 24 * 60 * 60_000;

/**
 * The run of a card on another role's task, stopped by the accounts: a retry would be refused as a task given to someone
 * else, now or when it is due, so none is planned. Not for a run that also carries a comment for its role: that one has a retry.
 */
export async function cardWaitsForAccounts(db: Db, run: Pick<typeof heartbeatRuns.$inferSelect, "companyId" | "agentId" | "contextSnapshot">): Promise<boolean> {
  const { interactionId, issueId } = parseObject(run.contextSnapshot);
  if (typeof interactionId !== "string" || typeof issueId !== "string" || !isUuidLike(interactionId) || !isUuidLike(issueId)) return false;
  const [card] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
    .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, issueThreadInteractions.companyId)))
    .where(and(eq(issueThreadInteractions.id, interactionId), eq(issueThreadInteractions.companyId, run.companyId), eq(issueThreadInteractions.issueId, issueId),
      eq(issueThreadInteractions.addresseeAgentId, run.agentId), eq(issueThreadInteractions.status, "pending"),
      or(isNull(issues.assigneeAgentId), ne(issues.assigneeAgentId, run.agentId)))).limit(1);
  return Boolean(card);
}

/** The accounts of the chain stopped this run: every step was full, the role moved to another step, or it met the limit while it worked. */
function accountsStopped(run: HeldCard["run"]): boolean {
  if (run.status === "failed") return isAiFallbackLimitStop(run);
  return run.status === "cancelled" && (run.errorCode === "provider_limit_wait" || run.errorCode === "ai_fallback_move");
}

export async function heldCards(db: Db, now: Date): Promise<HeldCard[]> {
  const last = db.select({
    id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error, resultJson: heartbeatRuns.resultJson,
    contextSnapshot: heartbeatRuns.contextSnapshot, responsibleUserId: heartbeatRuns.responsibleUserId, finishedAt: heartbeatRuns.finishedAt,
    createdAt: heartbeatRuns.createdAt,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, issueThreadInteractions.companyId), eq(heartbeatRuns.agentId, issueThreadInteractions.addresseeAgentId),
    sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueThreadInteractions.issueId}::text`,
    sql`${heartbeatRuns.contextSnapshot} ->> 'interactionId' = ${issueThreadInteractions.id}::text`,
    or(ne(heartbeatRuns.status, "cancelled"), isNotNull(heartbeatRuns.startedAt), isNull(heartbeatRuns.errorCode), notInArray(heartbeatRuns.errorCode, DROPPED_WITH_THE_TASK)),
  )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1).as("held_card_last_run");
  const request = db.select({ status: agentWakeupRequests.status, requestedAt: agentWakeupRequests.requestedAt }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, issueThreadInteractions.companyId), eq(agentWakeupRequests.agentId, issueThreadInteractions.addresseeAgentId),
    sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueThreadInteractions.issueId}::text`,
    sql`${agentWakeupRequests.payload} ->> 'interactionId' = ${issueThreadInteractions.id}::text`,
  )).orderBy(sql`${inArray(agentWakeupRequests.status, LIVE_WAKES)} desc`, desc(agentWakeupRequests.requestedAt)).limit(1).as("held_card_last_request");
  const rows = await db.select({ card: issueThreadInteractions, agent: agents, projectId: issues.projectId,
    request: { status: request.status, requestedAt: request.requestedAt }, run: {
    id: last.id, status: last.status, errorCode: last.errorCode, error: last.error, resultJson: last.resultJson,
    contextSnapshot: last.contextSnapshot, responsibleUserId: last.responsibleUserId, createdAt: last.createdAt, finishedAt: last.finishedAt,
  } }).from(issueThreadInteractions)
    .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, issueThreadInteractions.companyId)))
    .innerJoin(agents, and(eq(agents.id, issueThreadInteractions.addresseeAgentId), eq(agents.companyId, issueThreadInteractions.companyId)))
    .innerJoinLateral(last, sql`true`)
    .leftJoinLateral(request, sql`true`)
    .where(and(
      eq(issueThreadInteractions.status, "pending"), isNull(issueThreadInteractions.addresseeUserId),
      isNull(issues.hiddenAt), notInArray(issues.status, ["done", "cancelled"]),
      // On its own task the role has a retry, as for any of its runs.
      or(isNull(issues.assigneeAgentId), ne(issues.assigneeAgentId, agents.id)),
      inArray(last.status, ["failed", "cancelled"]), isNotNull(last.finishedAt), gt(last.finishedAt, new Date(now.getTime() - HELD_CARD_MAX_AGE_MS)),
    )).orderBy(desc(issueThreadInteractions.createdAt), asc(issueThreadInteractions.id));
  return rows.filter(({ agent, run, request }) => agentFollowsChain(agent) && accountsStopped(run)
    // A request made since, neither refused nor waiting, has given the card to its addressee.
    && (!request || request.requestedAt <= run.createdAt || LIVE_WAKES.includes(request.status) || REFUSED_WAKES.includes(request.status)));
}

const replaysOf = (run: HeldCard["run"]) => Number(parseObject(run.contextSnapshot)[REPLAYS_KEY]) || 0;

/** The host's own sign-in stopped this run: the chain does not choose it, and cannot tell when it is open again. */
function hostStopped(run: HeldCard["run"]): string | null {
  const limit = parseObject(parseObject(run.resultJson).providerLimitWait);
  return run.errorCode === "provider_limit_wait" && limit.aiFallbackChainFull !== true && typeof limit.grantId !== "string" ? String(limit.resetAt) : null;
}

/**
 * When this card may be sent, 0 when at once. The first time at once, then no sooner than an account is read again; a move
 * is one more start, not a refusal.
 */
export function heldCardSendableAt({ run, request }: HeldCard, chainKnown: boolean, now: number): number {
  const finished = run.finishedAt!.getTime();
  // A request under way: about to be settled just after its run, else it starts a run by itself or is refused.
  if (request && LIVE_WAKES.includes(request.status)) return now + (now - finished < SETTLING_MS ? SETTLED_AGAIN_MS : HELD_ACCOUNT_READ_EVERY_MS);
  // Refused since for a reason of its own, such as the role's runs of the day.
  if (request && request.requestedAt > run.createdAt && request.requestedAt.getTime() + HELD_ACCOUNT_READ_EVERY_MS > now) return request.requestedAt.getTime() + HELD_ACCOUNT_READ_EVERY_MS;
  if (replaysOf(run) < (run.errorCode === "ai_fallback_move" ? 2 : 1)) return 0;
  const host = hostStopped(run);
  if (host !== null) return Math.max(finished + HELD_ACCOUNT_READ_EVERY_MS, Date.parse(host) || 0);
  return finished + (chainKnown ? AI_FALLBACK_USAGE_TTL_MS : HELD_ACCOUNT_READ_EVERY_MS);
}

/**
 * Another role's run waits for its turn on the task of this card, such as a comment this role was called by. A wake now
 * would drop it, as any wake of a role that does not have the task does: the card goes after it. A retry left by a role
 * that has lost the task is not waited for: when due it is refused, by the same rule as here.
 */
async function anotherCallWaits(db: Db, { card }: HeldCard): Promise<boolean> {
  const waiting = await db.select({ status: heartbeatRuns.status, agentId: heartbeatRuns.agentId, retryReason: heartbeatRuns.scheduledRetryReason,
    contextSnapshot: heartbeatRuns.contextSnapshot, issueStatus: issues.status, executionState: issues.executionState }).from(heartbeatRuns)
    .innerJoin(issues, and(eq(issues.id, card.issueId), eq(issues.companyId, card.companyId)))
    .where(and(eq(heartbeatRuns.companyId, card.companyId), sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${card.issueId}`,
      inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]),
      or(isNull(issues.assigneeAgentId), ne(heartbeatRuns.agentId, issues.assigneeAgentId))));
  return waiting.some(run => {
    if (run.status === "queued" || isNonAssigneeWorkspaceBusyRetry(run.retryReason, parseObject(run.contextSnapshot))) return true;
    const reviewer = run.issueStatus === "in_review" ? parseIssueExecutionState(run.executionState)?.currentParticipant : null;
    return reviewer?.type === "agent" && reviewer.agentId === run.agentId;
  });
}

/** Sends the card to its addressee as when it was written. False when the role may not start on this task now, or the request was refused. */
export async function sendHeldCard(db: Db, wake: UnansweredQuestionWake, held: HeldCard, now: Date): Promise<boolean> {
  const { card, agent, projectId, run } = held;
  const governedAction = card.kind === "request_confirmation" && parseObject(card.payload).toolAction !== undefined;
  if (!issueThreadInteractionAttentionAgentAllowed({ agentId: agent.id, interaction: card as never, governedAction })
    || !(await evaluateAgentInvokabilityFromDb(db, agent)).invokable
    || await budgetService(db).getInvocationBlock(card.companyId, agent.id, { issueId: card.issueId, projectId })
    || await issueTreeControlService(db).getActivePauseHoldGate(card.companyId, card.issueId)
    || await anotherCallWaits(db, held)) return false;
  const request = cardWake(card, { reason: "interaction_pending", idempotencyKey: `interaction-pending:${card.id}:after-limit:${run.id}`,
    source: HELD_CARD_WAKE_SOURCE, ...(parseObject(run.contextSnapshot).interactionRelaunch === 1 ? { relaunch: 1 } : {}) });
  await wake(agent.id, { ...request, contextSnapshot: { ...request.contextSnapshot, [REPLAYS_KEY]: replaysOf(run) + 1 } });
  const [sent] = await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, card.companyId), eq(agentWakeupRequests.agentId, agent.id), eq(agentWakeupRequests.idempotencyKey, request.idempotencyKey),
  )).orderBy(desc(agentWakeupRequests.requestedAt)).limit(1);
  if (!sent || REFUSED_WAKES.includes(sent.status)) return false;
  await persistActivity(db, { companyId: card.companyId, actorType: "system", actorId: UNANSWERED_QUESTION_ACTOR_ID,
    action: UNANSWERED_QUESTION_WAKE_REPLAYED_ACTION, entityType: "issue", entityId: card.issueId,
    details: { interactionId: card.id, at: now.toISOString(), addresseeAgentId: agent.id, heldRunId: run.id, reason: "ai_account_available" } });
  return true;
}
