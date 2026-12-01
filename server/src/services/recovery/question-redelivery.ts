import { and, asc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { agentWakeupRequests, companies, heartbeatRuns, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { persistActivity } from "../activity-log.js";
import { notifyDeferredExecutionWork } from "../deferred-execution-notifications.js";
import { issueThreadInteractionAttentionAgentAllowed } from "../issue-thread-interaction-resolution.js";

export const QUESTION_REDELIVERY_REASON = "interaction_redelivery";
export const QUESTION_REDELIVERY_PENDING = "pending_question_redelivery";
export const QUESTION_REDELIVERY_SOURCE = "issue.interaction.redelivered";

type Scope = { companyId: string; issueId: string; interactionId: string };
type Receipt = typeof agentWakeupRequests.$inferSelect;
type Decision = { outcome: "saved" | "existing" | "live"; wake: Receipt } | { outcome: "ineligible" };

export function questionRedeliveryKey(issueId: string, interactionId: string) {
  return `interaction-redelivery:${issueId}:${interactionId}`;
}

export async function findLiveQuestionWake(db: Db, input: {
  companyId: string; interactionId: string; agentId: string; exceptId?: string;
}) {
  const [live] = await db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.agentId, input.agentId),
    inArray(agentWakeupRequests.status, ["queued", "claimed", "deferred_issue_execution"]),
    sql`${agentWakeupRequests.payload}->>'interactionId' = ${input.interactionId}`,
    input.exceptId ? ne(agentWakeupRequests.id, input.exceptId) : undefined,
  )).orderBy(asc(agentWakeupRequests.requestedAt)).limit(1);
  return live;
}

/** Internal recovery only. The caller can select a card, never the actor, destination or recipient. */
export async function saveQuestionRedelivery(db: Db, scope: Scope): Promise<Decision> {
  return db.transaction(async (tx): Promise<Decision> => {
    // Serialize with ordinary queue admission. Resolution can hold the card first,
    // so do not wait for the card while holding the issue row.
    const [issue] = await tx.select({ status: issues.status, hiddenAt: issues.hiddenAt })
      .from(issues).innerJoin(companies, eq(companies.id, issues.companyId)).where(and(
        eq(issues.id, scope.issueId), eq(issues.companyId, scope.companyId), eq(companies.status, "active"),
      )).for("update", { of: issues });
    if (!issue || issue.hiddenAt || ["done", "cancelled"].includes(issue.status)) return { outcome: "ineligible" };

    const [card] = await tx.select().from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.id, scope.interactionId), eq(issueThreadInteractions.issueId, scope.issueId),
      eq(issueThreadInteractions.companyId, scope.companyId),
    )).for("update", { noWait: true });
    if (!card?.addresseeAgentId || card.addresseeUserId || card.kind !== "ask_user_questions") {
      return { outcome: "ineligible" };
    }

    const key = questionRedeliveryKey(scope.issueId, card.id);
    const [existing] = await tx.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, scope.companyId),
      eq(agentWakeupRequests.reason, QUESTION_REDELIVERY_REASON),
      eq(agentWakeupRequests.idempotencyKey, key),
    )).limit(1);
    if (existing) return { outcome: "existing", wake: existing };
    if (card.status !== "pending" ||
        !issueThreadInteractionAttentionAgentAllowed({ agentId: card.addresseeAgentId, interaction: card as never })) {
      return { outcome: "ineligible" };
    }

    const live = await findLiveQuestionWake(tx as unknown as Db, {
      companyId: scope.companyId, interactionId: card.id, agentId: card.addresseeAgentId,
    });
    if (live) return { outcome: "live", wake: live };

    const runMatches = and(
      eq(heartbeatRuns.companyId, scope.companyId), eq(heartbeatRuns.agentId, card.addresseeAgentId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${scope.issueId}`,
      sql`${heartbeatRuns.contextSnapshot}->>'interactionId' = ${card.id}`,
      sql`${heartbeatRuns.contextSnapshot}->>'wakeReason' = 'interaction_pending'`,
    );
    const [liveRun] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      runMatches, inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
    )).limit(1);
    if (liveRun) return { outcome: "ineligible" };

    // A deferral is not a passage. Prove separate runs for the original wake
    // and the single automatic relaunch, using the persisted card context.
    const finished = and(runMatches, inArray(heartbeatRuns.status, ["succeeded", "failed", "cancelled", "timed_out"]),
      isNotNull(heartbeatRuns.startedAt), isNotNull(heartbeatRuns.finishedAt),
      sql`${heartbeatRuns.startedAt} >= ${card.createdAt.toISOString()}::timestamptz`);
    const [original] = await tx.select({ id: heartbeatRuns.id, finishedAt: heartbeatRuns.finishedAt })
      .from(heartbeatRuns).where(and(finished, sql`${heartbeatRuns.contextSnapshot}->>'interactionRelaunch' is null`))
      .orderBy(asc(heartbeatRuns.startedAt)).limit(1);
    const [relaunch] = original ? await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(finished, sql`${heartbeatRuns.contextSnapshot}->>'interactionRelaunch' = '1'`,
        sql`${heartbeatRuns.startedAt} >= ${original.finishedAt!.toISOString()}::timestamptz`))
      .orderBy(asc(heartbeatRuns.startedAt)).limit(1) : [];
    if (!original || !relaunch) return { outcome: "ineligible" };

    const named = {
      issueId: card.issueId, interactionId: card.id, interactionKind: card.kind,
      sourceCommentId: card.sourceCommentId, sourceRunId: card.sourceRunId,
    };
    const [wake] = await tx.insert(agentWakeupRequests).values({
      companyId: card.companyId, agentId: card.addresseeAgentId, source: "automation", triggerDetail: "system",
      reason: QUESTION_REDELIVERY_REASON, status: QUESTION_REDELIVERY_PENDING, idempotencyKey: key,
      requestedByActorType: card.createdByAgentId ? "agent" : card.createdByUserId ? "user" : "system",
      requestedByActorId: card.createdByAgentId ?? card.createdByUserId ?? null,
      payload: { ...named, mutation: "interaction",
        _paperclipWakeContext: { ...named, taskId: card.issueId, wakeReason: "interaction_pending", source: QUESTION_REDELIVERY_SOURCE },
      },
    }).returning();
    await persistActivity(tx as unknown as Db, {
      companyId: scope.companyId, actorType: "system", actorId: QUESTION_REDELIVERY_REASON,
      action: "issue.thread_interaction_redelivery_saved", entityType: "issue", entityId: scope.issueId,
      details: { interactionId: card.id, wakeupRequestId: wake.id, originalRunId: original.id, relaunchRunId: relaunch.id },
    });
    await notifyDeferredExecutionWork(tx, { companyId: scope.companyId, requestId: wake.id });
    return { outcome: "saved", wake };
  });
}
