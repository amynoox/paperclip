// STUDIO-0089 (lot 26, R2): a question one role asks another, left without an answer, is taken up by the server.
//
// The facts. Production, 22 Nov 2026. TR-2394: a card addressed to the CTO; the CTO was woken once, at the card's
// creation, its run succeeded, and it did not answer; nothing woke it again and the card waited for hours. A card
// wakes its addressee once (routes/issues.ts, the `interaction-pending:<card>` wake) and never again.
//
// The rule, for a pending question or confirmation addressed to an AGENT, on an open task:
// - nothing is done while the addressee has not read yet: a wake of the addressee for this card is still in the
//   queue, or a run of the addressee for it is queued or running. They are read BY THE CARD, wherever they were
//   delivered: on the card's task, or on a task of the addressee itself when the card's wake named one. Nor while
//   the addressee is paused or stopped by its budget: that is left to the resume, as before;
// - after `relaunchAfterMinutes` (5), ONCE per card: the addressee is woken again, with the wake of the card's
//   creation under another request reason and key. The relaunch is NOT sent when the card's first wake led to no
//   successful run of the addressee on this task (a router refusal, the dependency gate, a failure): a second wake
//   would end the same way. That is said on the task;
// - after `managerAfterMinutes` (15), ONCE per card, and only once the relaunch is spent: a new card on the same task,
//   written by the system and addressed to the direct manager of the addressee, with its wake. No manager, or one
//   that cannot be addressed: nothing more, said once on the task;
// - the card written to the manager is relaunched once like any other, and never gives a card to the manager above;
// - when the question is no longer pending, the server withdraws ITS OWN card to the manager if that one still
//   waits, so that nothing it wrote keeps the task waiting;
// - a card that already waited a day is left alone (a card open for long is told to the owner by another piece);
// - STUDIO-0124: "not read yet" holds the manager back only until the manager's due time: past it, the manager is
//   asked anyway, and the manager's card says what still holds the question (the addressee's live run or wake on the
//   task). Bench of 1 Dec 2026: a live run of the addressee on the task held the manager back for as long as it lived;
// - STUDIO-0124: a wake of the card's addressee skipped by a tree hold is sent again once no tree hold covers the
//   task any more, once per skipped wake. Bench of 1 Dec 2026: the manager's card was written, its wake skipped by
//   the hold, and nothing woke the manager after the hold was lifted (a skipped wake is a finished row, which the
//   release of the hold does not promote).
// Never: an answer in someone's place, another's card closed, a card addressed to a person relaunched.
//
// Once-ness is read from what is stored, with no counter: the relaunch from its line of activity (written under the
// card's row lock, before the wake), the manager's card from its idempotency key (unique per task).
// Cadence: every open task a role holds is looked at on the recovery notices that touch it and at the deadline given
// back here: by the stranded-assignment queue (todo, in_progress, in_review), and for a blocked task by the
// resolved-dependency queue when all its blockers are done, else by the company's blocked-task review
// (recovery/work.ts, blocked-task-review.ts). No queue looks at every task in turn any more: a card with a step still
// to come always gives back a deadline, the due time of that step or a look a minute later.
// The delays live in the company's `interaction_resolver_governance` (`unansweredAgentQuestion`); `enabled: false`
// switches the piece off for the company.
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, like, notInArray, or, sql } from "drizzle-orm";
import { activityLog, agentWakeupRequests, agents, companies, heartbeatRuns, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { persistActivity } from "../activity-log.js";
import { evaluateAgentAddressabilityFromDb, evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { issueThreadInteractionAttentionAgentAllowed } from "../issue-thread-interaction-resolution.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";
import {
  QUESTION_REDELIVERY_PENDING, QUESTION_REDELIVERY_REASON, questionRedeliveryKey, saveQuestionRedelivery,
} from "./question-redelivery.js";

const LIVE_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"];
const LIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"];
const CARD_KINDS = ["ask_user_questions", "request_confirmation"];
export const UNANSWERED_QUESTION_ACTOR_ID = "unanswered-agent-question";
export const UNANSWERED_QUESTION_RELAUNCH_REASON = "interaction_relaunch";
export const UNANSWERED_QUESTION_RELAUNCHED_ACTION = "issue.thread_interaction_relaunched";
export const UNANSWERED_QUESTION_MANAGER_ACTION = "issue.thread_interaction_manager_asked";
export const UNANSWERED_QUESTION_WAKE_REPLAYED_ACTION = "issue.thread_interaction_wake_replayed";
export const TREE_HOLD_SKIP_REASON = "issue_tree_hold_active";
export const UNANSWERED_QUESTION_MANAGER_KEY_PREFIX = "unanswered-question:";
export const UNANSWERED_QUESTION_RELAUNCH_DEFAULT_MINUTES = 5;
export const UNANSWERED_QUESTION_MANAGER_DEFAULT_MINUTES = 15;
export const UNANSWERED_QUESTION_MAX_AGE_MS = 24 * 60 * 60_000;
/** The next look at a card whose state can change with no notice of its task: a paused or stopped addressee, its wake
 * or run on another task, a tree hold, a wake that starts no run. */
export const UNANSWERED_QUESTION_RELOOK_MS = 60_000;

export const unansweredQuestionRelaunchKey = (interactionId: string) => `interaction-pending:${interactionId}:relance:1`;
export const unansweredQuestionManagerKey = (interactionId: string) => `${UNANSWERED_QUESTION_MANAGER_KEY_PREFIX}${interactionId}:manager`;
export const unansweredQuestionReplayKey = (interactionId: string, skippedWakeId: string) =>
  `interaction-pending:${interactionId}:after-hold:${skippedWakeId}`;

export type UnansweredQuestionWake = (agentId: string, request: {
  source: "automation";
  triggerDetail: "system";
  reason: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  requestedByActorType: "system";
  requestedByActorId: string;
  contextSnapshot: Record<string, unknown>;
}) => Promise<unknown>;

export type UnansweredQuestionOutcome =
  | "not_due" | "too_old" | "not_answerable" | "addressee_held" | "not_read_yet" | "relaunched" | "relaunch_not_sent"
  | "redelivery_pending" | "manager_not_due" | "manager_asked" | "manager_not_asked" | "done" | "withdrawn"
  | "wake_replayed";

/** Whether a task has a card this piece reads (the first read of `relaunchUnansweredAgentQuestions`), as a filter. */
export const pendingAgentQuestionExists = (now: Date) => sql`exists (select 1 from ${issueThreadInteractions} card
  where card.company_id = ${issues.companyId} and card.issue_id = ${issues.id} and card.status = 'pending'
    and card.kind in (${sql.join(CARD_KINDS.map(kind => sql`${kind}`), sql`, `)})
    and card.addressee_agent_id is not null and card.addressee_user_id is null
    and (card.created_at >= ${new Date(now.getTime() - UNANSWERED_QUESTION_MAX_AGE_MS).toISOString()}::timestamptz
      or card.idempotency_key like ${`${UNANSWERED_QUESTION_MANAGER_KEY_PREFIX}%`}) offset 0)`;

/** The company's delays, in milliseconds; null when the company switched the piece off. */
export function readUnansweredQuestionSettings(governance: unknown): { relaunchAfterMs: number; managerAfterMs: number } | null {
  const raw = governance && typeof governance === "object"
    ? (governance as Record<string, unknown>).unansweredAgentQuestion : null;
  const settings = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (settings.enabled === false) return null;
  const minutes = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= 1 ? value : fallback;
  const relaunchAfterMs = minutes(settings.relaunchAfterMinutes, UNANSWERED_QUESTION_RELAUNCH_DEFAULT_MINUTES) * 60_000;
  // The manager is never asked before the addressee's relaunch is due.
  const managerAfterMs = Math.max(relaunchAfterMs,
    minutes(settings.managerAfterMinutes, UNANSWERED_QUESTION_MANAGER_DEFAULT_MINUTES) * 60_000);
  return { relaunchAfterMs, managerAfterMs };
}

/** The persisted terminal run supplies both IDs. Once saved, the deferred worker owns delivery. */
export async function redeliverAfterQuestionRelaunch(db: Db, run: typeof heartbeatRuns.$inferSelect) {
  const context = run.contextSnapshot;
  if (!run.startedAt || !run.finishedAt || context?.wakeReason !== "interaction_pending" ||
      context.interactionRelaunch !== 1 || typeof context.issueId !== "string" ||
      typeof context.interactionId !== "string" || context.interactionIssueId) return;
  const [company] = await db.select({ governance: companies.interactionResolverGovernance }).from(companies)
    .where(eq(companies.id, run.companyId));
  if (!company || !readUnansweredQuestionSettings(company.governance)) return;
  await saveQuestionRedelivery(db, { companyId: run.companyId, issueId: context.issueId, interactionId: context.interactionId });
}

function titleOf(card: typeof issueThreadInteractions.$inferSelect) {
  const payload = (card.payload ?? {}) as unknown as Record<string, unknown>;
  const questions = Array.isArray(payload.questions) ? payload.questions as Array<Record<string, unknown>> : [];
  const text = [card.title, payload.title, payload.prompt, questions[0]?.prompt]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  return (text ?? "untitled question").trim().replace(/\s+/g, " ").slice(0, 160);
}

/** The wake a card sends its addressee when it is created (routes/issues.ts), under the reason and key given. */
export function cardWake(card: { id: string; issueId: string; kind: string; sourceCommentId: string | null; sourceRunId: string | null },
  request: { reason: string; idempotencyKey: string; source: string; relaunch?: number; wakeIssueId?: string }) {
  // The task the wake is delivered on: the card's own, or the addressee's task the card's first wake named.
  const issueId = request.wakeIssueId ?? card.issueId;
  const named = { interactionId: card.id, interactionKind: card.kind, sourceCommentId: card.sourceCommentId ?? null,
    sourceRunId: card.sourceRunId ?? null, ...(request.relaunch ? { interactionRelaunch: request.relaunch } : {}),
    ...(issueId !== card.issueId ? { interactionIssueId: card.issueId } : {}) };
  return {
    source: "automation" as const, triggerDetail: "system" as const, reason: request.reason,
    payload: { issueId, ...named, mutation: "interaction" },
    idempotencyKey: request.idempotencyKey,
    requestedByActorType: "system" as const, requestedByActorId: UNANSWERED_QUESTION_ACTOR_ID,
    // Dispatch admits an addressee on a task it does not own from the run context, not from the request's reason:
    // `interaction_pending` and the named card, still pending and addressed to it (verifyAddresseeInteractionWake).
    contextSnapshot: { issueId, taskId: issueId, ...named, wakeReason: "interaction_pending", source: request.source },
  };
}

export async function relaunchUnansweredAgentQuestions(db: Db, input: {
  companyId: string;
  issueId: string;
  wake: UnansweredQuestionWake;
  invocationBlocked?: (agentId: string, issueId: string, projectId: string | null) => Promise<boolean>;
  /** Whether a pause tree hold covers the task now (issue-tree-control getActivePauseHoldGate). */
  treeHoldActive?: (issueId: string) => Promise<boolean>;
  now?: Date;
  /** The next time this task is worth another look (a card's relaunch or manager delay). */
  onDeferredDeadline?: (at: number) => void;
}): Promise<Array<{ interactionId: string; outcome: UnansweredQuestionOutcome }>> {
  const now = input.now ?? new Date();
  // The cheap read first: most tasks carry no pending card addressed to an agent and stop here. Cards that already
  // waited a day are not read (they would take the places of the day's cards), except the server's own cards to
  // managers, which are still withdrawn.
  const cards = await db.select().from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, input.companyId), eq(issueThreadInteractions.issueId, input.issueId),
    eq(issueThreadInteractions.status, "pending"), inArray(issueThreadInteractions.kind, CARD_KINDS),
    isNotNull(issueThreadInteractions.addresseeAgentId), isNull(issueThreadInteractions.addresseeUserId),
    or(gte(issueThreadInteractions.createdAt, new Date(now.getTime() - UNANSWERED_QUESTION_MAX_AGE_MS)),
      like(issueThreadInteractions.idempotencyKey, `${UNANSWERED_QUESTION_MANAGER_KEY_PREFIX}%`)),
  )).orderBy(asc(issueThreadInteractions.createdAt)).limit(20);
  if (cards.length === 0) return [];
  const [issue] = await db.select({ status: issues.status, hiddenAt: issues.hiddenAt, projectId: issues.projectId,
    governance: companies.interactionResolverGovernance })
    .from(issues).innerJoin(companies, eq(companies.id, issues.companyId))
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.issueId)));
  if (!issue || issue.hiddenAt || ["done", "cancelled"].includes(issue.status)) return [];
  // Switched off for the company: nothing is relaunched and no manager is asked, but the server still withdraws the
  // cards it wrote itself once their question no longer waits.
  const settings = readUnansweredQuestionSettings(issue.governance);
  const interactions = issueThreadInteractionService(db);
  const outcomes: Array<{ interactionId: string; outcome: UnansweredQuestionOutcome }> = [];
  const say = (card: { id: string }, action: string, details: Record<string, unknown>, runner: Db = db) =>
    persistActivity(runner, { companyId: input.companyId, actorType: "system", actorId: UNANSWERED_QUESTION_ACTOR_ID,
      action, entityType: "issue", entityId: input.issueId, details: { interactionId: card.id, at: now.toISOString(), ...details } });
  /** When the task said this of the card (the time of the pass that said it), or null. */
  const said = async (card: { id: string }, action: string, runner: Db = db): Promise<Date | null> => {
    const [row] = await runner.select({ at: activityLog.createdAt, details: activityLog.details }).from(activityLog)
      .where(and(eq(activityLog.companyId, input.companyId), eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, input.issueId), eq(activityLog.action, action),
        sql`${activityLog.details}->>'interactionId' = ${card.id}`)).orderBy(asc(activityLog.createdAt)).limit(1);
    if (!row) return null;
    const at = new Date(String((row.details as Record<string, unknown> | null)?.at ?? ""));
    return Number.isNaN(at.getTime()) ? row.at : at;
  };
  // The addressee's wakes and runs FOR THIS CARD, wherever they were delivered: on the card's task, or on a task of
  // the addressee itself when the card's wake named one (the request and the run's context then carry the card).
  const wakeForCard = (card: { id: string }) => or(sql`${agentWakeupRequests.payload}->>'issueId' = ${input.issueId}`,
    sql`${agentWakeupRequests.payload}->>'interactionId' = ${card.id}`);
  const runForCard = (card: { id: string }) => or(sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${input.issueId}`,
    sql`${heartbeatRuns.contextSnapshot}->>'interactionId' = ${card.id}`);

  const lookAgain = () => input.onDeferredDeadline?.(now.getTime() + UNANSWERED_QUESTION_RELOOK_MS);

  for (const card of cards) {
    const outcome = await (async (): Promise<UnansweredQuestionOutcome | null> => {
      const addresseeAgentId = card.addresseeAgentId!;
      // The server's own card to a manager: withdrawn once the question it speaks of is no longer pending.
      const about = card.idempotencyKey?.startsWith(UNANSWERED_QUESTION_MANAGER_KEY_PREFIX) && !card.createdByAgentId && !card.createdByUserId
        ? card.idempotencyKey.slice(UNANSWERED_QUESTION_MANAGER_KEY_PREFIX.length).split(":")[0]! : null;
      if (about) {
        const [question] = await db.select({ status: issueThreadInteractions.status }).from(issueThreadInteractions)
          .where(and(eq(issueThreadInteractions.companyId, input.companyId), eq(issueThreadInteractions.id, about)));
        if (question?.status !== "pending") {
          await interactions.withdrawInteraction({ id: input.issueId, companyId: input.companyId }, card.id,
            { reason: "The question this card speaks of is no longer waiting for an answer." }, { systemId: UNANSWERED_QUESTION_ACTOR_ID });
          return "withdrawn";
        }
      }
      if (!settings) return null;
      // STUDIO-0124: the card's last wake to its addressee was skipped by a tree hold, and no hold covers the task any
      // more: that wake is sent again, once per skipped wake (its key names the skipped row). Nothing is sent while
      // the addressee still has a live wake or run for the card, or while a hold still covers the task.
      if (input.treeHoldActive && now.getTime() - card.createdAt.getTime() <= UNANSWERED_QUESTION_MAX_AGE_MS) {
        const [lastWake] = await db.select({ id: agentWakeupRequests.id, status: agentWakeupRequests.status,
          reason: agentWakeupRequests.reason, payload: agentWakeupRequests.payload }).from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.agentId, addresseeAgentId),
          sql`${agentWakeupRequests.payload}->>'interactionId' = ${card.id}`))
          .orderBy(desc(agentWakeupRequests.requestedAt), desc(agentWakeupRequests.createdAt)).limit(1);
        if (lastWake?.status === "skipped" && lastWake.reason === TREE_HOLD_SKIP_REASON) {
          const [liveRun] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, addresseeAgentId),
            inArray(heartbeatRuns.status, LIVE_RUN_STATUSES), runForCard(card))).limit(1);
          if (!liveRun && await input.treeHoldActive(input.issueId)) lookAgain();
          else if (!liveRun) {
            const skippedPayload = (lastWake.payload ?? {}) as Record<string, unknown>;
            const wakeIssueId = typeof skippedPayload.issueId === "string" && skippedPayload.issueId !== card.issueId
              ? skippedPayload.issueId : undefined;
            const relaunch = skippedPayload.interactionRelaunch === 1 ? 1 : undefined;
            await say(card, UNANSWERED_QUESTION_WAKE_REPLAYED_ACTION, { addresseeAgentId, skippedWakeId: lastWake.id,
              reason: TREE_HOLD_SKIP_REASON });
            await input.wake(addresseeAgentId, cardWake(card, { reason: "interaction_pending",
              idempotencyKey: unansweredQuestionReplayKey(card.id, lastWake.id), source: "issue.interaction.replayed_after_hold",
              ...(relaunch ? { relaunch } : {}), ...(wakeIssueId ? { wakeIssueId } : {}) }))
              .catch(err => logger.warn({ err, issueId: input.issueId, interactionId: card.id, agentId: addresseeAgentId },
                "the wake of a question skipped by a tree hold could not be sent again"));
            lookAgain();
            return "wake_replayed";
          }
        }
      }
      const relaunchAt = card.createdAt.getTime() + settings.relaunchAfterMs;
      if (now.getTime() < relaunchAt) { input.onDeferredDeadline?.(relaunchAt); return "not_due"; }
      // A card that already waited a day is not taken up: when this piece is put in service, the cards left for days
      // are not all relaunched at once.
      if (now.getTime() - card.createdAt.getTime() > UNANSWERED_QUESTION_MAX_AGE_MS) return "too_old";
      const managerDone = about !== null || Boolean((await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
        .where(and(eq(issueThreadInteractions.companyId, input.companyId), eq(issueThreadInteractions.issueId, input.issueId),
          eq(issueThreadInteractions.idempotencyKey, unansweredQuestionManagerKey(card.id)))).limit(1))[0])
        || Boolean(await said(card, UNANSWERED_QUESTION_MANAGER_ACTION));
      const relaunchDone = await said(card, UNANSWERED_QUESTION_RELAUNCHED_ACTION);
      if (relaunchDone && managerDone) return "done";
      // The same attention rule as the wake of the card's creation: an agent that may not answer is not woken.
      const payload = (card.payload ?? {}) as unknown as Record<string, unknown>;
      if (!issueThreadInteractionAttentionAgentAllowed({ agentId: addresseeAgentId, interaction: card as never,
        governedAction: card.kind === "request_confirmation" && payload.toolAction !== undefined })) return "not_answerable";
      const [addressee] = await db.select().from(agents)
        .where(and(eq(agents.companyId, input.companyId), eq(agents.id, addresseeAgentId)));
      if (!addressee || !(await evaluateAgentInvokabilityFromDb(db, addressee)).invokable
          || (input.invocationBlocked && await input.invocationBlocked(addresseeAgentId, input.issueId, issue.projectId))) {
        lookAgain();
        return "addressee_held";
      }
      // STUDIO-0131: the live run first, the wake only when no run lives. Bench of studio.39, 2 Dec 2026 (A1): while a
      // run is running, the wake that started it is still `claimed`; read first, it made the manager's card cite the
      // wake ("A wake of X ... has been waiting since") instead of the run that holds the question.
      const [liveRun] = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status,
        startedAt: heartbeatRuns.startedAt, createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, addresseeAgentId),
        inArray(heartbeatRuns.status, LIVE_RUN_STATUSES), runForCard(card))).limit(1);
      const [liveWake] = liveRun ? [] : await db.select({ id: agentWakeupRequests.id, status: agentWakeupRequests.status,
        requestedAt: agentWakeupRequests.requestedAt }).from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.agentId, addresseeAgentId),
        inArray(agentWakeupRequests.status, LIVE_WAKE_STATUSES), wakeForCard(card))).limit(1);
      // The manager is asked after its delay, and never sooner after the relaunch than a card relaunched on time
      // would have had: a card that was already old when it was relaunched still leaves its addressee that time.
      const managerAfterRelaunch = (relaunchedAt: Date) => Math.max(card.createdAt.getTime() + settings.managerAfterMs,
        relaunchedAt.getTime() + settings.managerAfterMs - settings.relaunchAfterMs);
      const managerAt = relaunchDone ? managerAfterRelaunch(relaunchDone) : card.createdAt.getTime() + settings.managerAfterMs;
      // STUDIO-0124: "not read yet" holds the manager back only until the manager's due time. Past it, the manager is
      // asked anyway (the relaunch, not sent, is left for after), and its card says what still holds the question.
      let addresseeBusy: { wakeupRequestId?: string; runId?: string; status: string; since: string } | null = null;
      if (liveWake || liveRun) {
        if (managerDone || now.getTime() < managerAt) {
          if (!managerDone) input.onDeferredDeadline?.(managerAt);
          // The relaunch left for after is due as soon as that wake or run is over.
          if (!relaunchDone) lookAgain();
          return "not_read_yet";
        }
        addresseeBusy = liveRun
          ? { runId: liveRun.id, status: liveRun.status, since: (liveRun.startedAt ?? liveRun.createdAt).toISOString() }
          : { wakeupRequestId: liveWake!.id, status: liveWake!.status, since: liveWake!.requestedAt.toISOString() };
      }

      if (!relaunchDone && !addresseeBusy) {
        const [firstWake] = await db.select({ id: agentWakeupRequests.id, payload: agentWakeupRequests.payload })
          .from(agentWakeupRequests).where(and(
            eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.agentId, addresseeAgentId),
            sql`${agentWakeupRequests.payload}->>'interactionId' = ${card.id}`))
          .orderBy(asc(agentWakeupRequests.requestedAt)).limit(1);
        const [readRun] = firstWake ? await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, addresseeAgentId),
          eq(heartbeatRuns.status, "succeeded"), gte(heartbeatRuns.finishedAt, card.createdAt), runForCard(card))).limit(1) : [];
        const sent = !firstWake || Boolean(readRun);
        // The relaunch goes where the first wake went. The card does not keep that task: the first wake's request
        // does. It must still be an open task of the addressee; otherwise the card's own task, as without it.
        const firstIssueId = (firstWake?.payload as Record<string, unknown> | null | undefined)?.issueId;
        const [own] = typeof firstIssueId === "string" && firstIssueId !== input.issueId
          ? await db.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, input.companyId),
            sql`${issues.id}::text = ${firstIssueId}`, eq(issues.assigneeAgentId, addresseeAgentId),
            notInArray(issues.status, ["done", "cancelled"]))).limit(1) : [];
        const wakeIssueId = own?.id;
        // Said under the card's row lock and before the wake: once, whatever becomes of the wake.
        const first = await db.transaction(async tx => {
          const [locked] = await tx.select({ status: issueThreadInteractions.status }).from(issueThreadInteractions)
            .where(eq(issueThreadInteractions.id, card.id)).for("update");
          if (locked?.status !== "pending" || await said(card, UNANSWERED_QUESTION_RELAUNCHED_ACTION, tx as unknown as Db)) return false;
          await say(card, UNANSWERED_QUESTION_RELAUNCHED_ACTION, { addresseeAgentId, sent,
            ...(sent ? {} : { reason: "first_wake_reached_no_successful_run" }),
            ...(sent && wakeIssueId ? { wakeIssueId } : {}) }, tx as unknown as Db);
          return true;
        });
        if (!first) { lookAgain(); return "done"; }
        if (!managerDone) input.onDeferredDeadline?.(managerAfterRelaunch(now));
        if (!sent) return "relaunch_not_sent";
        await input.wake(addresseeAgentId, cardWake(card, { reason: UNANSWERED_QUESTION_RELAUNCH_REASON,
          idempotencyKey: unansweredQuestionRelaunchKey(card.id), source: "issue.interaction.relaunched", relaunch: 1,
          ...(wakeIssueId ? { wakeIssueId } : {}) }))
          .catch(err => logger.warn({ err, issueId: input.issueId, interactionId: card.id, agentId: addresseeAgentId },
            "the relaunch of an unanswered question could not be enqueued"));
        return "relaunched";
      }

      if (now.getTime() < managerAt) { input.onDeferredDeadline?.(managerAt); return "manager_not_due"; }
      // The manager is asked over a live wake or run of the addressee: its relaunch is still to come.
      if (!relaunchDone) lookAgain();
      // The manager is asked at this due time exactly as before the last delivery existed, whatever that delivery's
      // state: a manager told once too often while a delivery waits costs nothing, a manager never told is a silent
      // block (bench of 1 Dec 2026). A delivery still waiting is named on the manager's card, never waited for.
      let redeliveryHeld: { wakeupRequestId: string; since: string; gate: string | null } | null = null;
      if (!about && card.kind === "ask_user_questions") {
        const [receipt] = await db.select({ id: agentWakeupRequests.id, createdAt: agentWakeupRequests.createdAt,
          error: agentWakeupRequests.error }).from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, input.companyId),
          eq(agentWakeupRequests.reason, QUESTION_REDELIVERY_REASON),
          eq(agentWakeupRequests.idempotencyKey, questionRedeliveryKey(input.issueId, card.id)),
          eq(agentWakeupRequests.status, QUESTION_REDELIVERY_PENDING),
        )).limit(1);
        if (receipt) redeliveryHeld = { wakeupRequestId: receipt.id, since: receipt.createdAt.toISOString(), gate: receipt.error ?? null };
      }
      const [manager] = addressee.reportsTo && addressee.reportsTo !== addressee.id ? await db.select().from(agents)
        .where(and(eq(agents.companyId, input.companyId), eq(agents.id, addressee.reportsTo))) : [];
      const refusal = !manager ? "no_manager"
        : !(await evaluateAgentAddressabilityFromDb(db, manager)).invokable ? "manager_not_addressable" : null;
      if (refusal) {
        await say(card, UNANSWERED_QUESTION_MANAGER_ACTION, { addresseeAgentId, asked: false, reason: refusal,
          ...(redeliveryHeld ? { redeliveryHeld } : {}), ...(addresseeBusy ? { addresseeBusy } : {}) });
        return "manager_not_asked";
      }
      const title = titleOf(card);
      let managerCard: Awaited<ReturnType<typeof interactions.create>>;
      try {
        managerCard = await interactions.create({ id: input.issueId, companyId: input.companyId }, {
          kind: "ask_user_questions", addresseeAgentId: manager!.id, idempotencyKey: unansweredQuestionManagerKey(card.id),
          title: `No answer: ${title}`, continuationPolicy: "none",
          payload: { version: 1, questions: [{ id: "decision", selectionMode: "single", required: true,
            prompt: `${addressee.name} has not answered the question "${title}" asked on this task.${addresseeBusy
              ? addresseeBusy.runId
                ? ` ${addressee.name} has a run on this task (${addresseeBusy.status} since ${addresseeBusy.since}) that has not answered it yet.`
                : ` A wake of ${addressee.name} for this task has been waiting since ${addresseeBusy.since} (${addresseeBusy.status}).`
              : ""}${redeliveryHeld
              ? ` A last delivery of the question to ${addressee.name} has been waiting since ${redeliveryHeld.since}${
                redeliveryHeld.gate ? ` (${redeliveryHeld.gate})` : ""}.` : ""} What do you decide?`,
            options: [{ id: "take_over", label: "I take it from here" }, { id: "leave_waiting", label: "Leave it waiting" }] }] },
        } as never, { systemId: UNANSWERED_QUESTION_ACTOR_ID }, { supersedePendingSiblingInteractions: false });
      } catch (err) {
        logger.warn({ err, issueId: input.issueId, interactionId: card.id, managerAgentId: manager!.id },
          "the card to the manager of an unanswered question could not be written");
        await say(card, UNANSWERED_QUESTION_MANAGER_ACTION, { addresseeAgentId, managerAgentId: manager!.id, asked: false, reason: "card_refused",
          ...(redeliveryHeld ? { redeliveryHeld } : {}), ...(addresseeBusy ? { addresseeBusy } : {}) });
        return "manager_not_asked";
      }
      await say(card, UNANSWERED_QUESTION_MANAGER_ACTION, { addresseeAgentId, managerAgentId: manager!.id, asked: true,
        managerInteractionId: managerCard.id, ...(redeliveryHeld ? { redeliveryHeld } : {}), ...(addresseeBusy ? { addresseeBusy } : {}) });
      if (managerCard.status === "pending") {
        await input.wake(manager!.id, cardWake({ id: managerCard.id, issueId: input.issueId, kind: managerCard.kind,
          sourceCommentId: null, sourceRunId: null },
          { reason: "interaction_pending", idempotencyKey: `interaction-pending:${managerCard.id}`, source: "issue.interaction.created" }))
          .catch(err => logger.warn({ err, issueId: input.issueId, interactionId: managerCard.id, agentId: manager!.id },
            "the manager of an unanswered question could not be woken"));
      }
      return "manager_asked";
    })();
    if (outcome) outcomes.push({ interactionId: card.id, outcome });
  }
  return outcomes;
}
