// STUDIO-0191: a coordination run on an issue that still has unresolved blockers.
//
// The role responsible for a follow-up issue may have to put a decision to a person while the issue the follow-up waits
// on is still open. A question must be asked from a run of its own issue (`sourceRunId must belong to the same issue`),
// and no ordinary wake starts a run on a blocked issue, so that role had no way to ask. This is that way, and it is
// narrow. `POST /api/issues/:id/coordination-run` asks for one run of the issue's ASSIGNEE on the issue, in the bounded
// mode of a blocked issue (`dependencyBlockedInteraction`):
// - it lifts no blocker, changes no status, no assignee and no workspace, and a checkout stays refused;
// - the caller is the assignee itself, a holder of `tasks:unblock` over the assignee, or the Board (routes/issues.ts);
// - it is refused when nothing blocks the issue (an ordinary wake does), when a run of the issue is live, and when a
//   card already waits for a person on the issue or on one of its open blockers, unless the caller names each such card
//   as being about another choice: one request to a person per choice.
//
// The wake reason never qualifies by itself, as for a stalled blocker (verifyBlockerStallWake): the doors of the queue
// read the request again, an activity row the route alone writes, for this issue and this assignee.
import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, heartbeatRuns, issueThreadInteractions, issues } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { conflict, unprocessable } from "../errors.js";
import { COORDINATION_RUN_KEY, COORDINATION_RUN_WAKE_REASON, readCoordinationRun } from "../modules/run-dispatch/domain/wake-context.js";
import { logActivity } from "./activity-log.js";
import { evaluateAgentInvokabilityFromDb } from "./agent-invokability.js";
import type { WakeupOptions } from "./heartbeat/run-preparation.js";
import { issueService } from "./issues.js";

export const COORDINATION_RUN_REQUESTED_ACTION = "issue.coordination_run_requested";
const COORDINATION_RUN_NOT_STARTED_ACTION = "issue.coordination_run_not_started";
const COORDINATION_ISSUE_STATUSES = ["todo", "in_progress", "in_review", "blocked"];
const LIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;
/** Two requests this close are one: the first one's run is being admitted. */
const DUPLICATE_REQUEST_MS = 30_000;

export const requestCoordinationRunSchema = z.object({
  /** What has to be coordinated or decided; the run reads it. */
  reason: z.string().trim().min(1).max(2_000),
  /** Cards that already wait for a person, which the caller has read and which are about another choice. */
  otherChoiceInteractionIds: z.array(z.string().uuid()).max(50).optional(),
}).strict();

type CoordinationActor = { actorType: "user" | "agent"; actorId: string; agentId: string | null; runId: string | null };

/** The cards that wait for a person on the issue or on its open blockers. */
async function pendingPersonCards(db: Pick<Db, "select">, companyId: string, issueIds: string[]) {
  return db.select({ interactionId: issueThreadInteractions.id, kind: issueThreadInteractions.kind,
    issueId: issues.id, issueIdentifier: issues.identifier })
    .from(issueThreadInteractions).innerJoin(issues, eq(issues.id, issueThreadInteractions.issueId))
    .where(and(eq(issueThreadInteractions.companyId, companyId), inArray(issueThreadInteractions.issueId, issueIds),
      eq(issueThreadInteractions.status, "pending"), isNull(issueThreadInteractions.addresseeAgentId)))
    .orderBy(asc(issueThreadInteractions.createdAt));
}

export async function requestCoordinationRun(input: {
  db: Db;
  issue: { id: string; companyId: string };
  actor: CoordinationActor;
  reason: string;
  otherChoiceInteractionIds?: string[];
  wakeup: (agentId: string, options: WakeupOptions) => Promise<{ id: string } | null>;
}) {
  const { db, actor } = input;
  const { companyId, id: issueId } = input.issue;
  const admitted = await db.transaction(async (tx) => {
    // The lock serializes two requests for one issue: the second one reads the first one's row.
    const [issue] = await tx.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId,
      conversationAgentId: issues.conversationAgentId, identifier: issues.identifier })
      .from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).for("update");
    if (!issue?.assigneeAgentId || issue.conversationAgentId) {
      throw unprocessable("A coordination run needs an issue assigned to an agent", { code: "coordination_no_assignee" });
    }
    const assigneeAgentId = issue.assigneeAgentId;
    if (!COORDINATION_ISSUE_STATUSES.includes(issue.status)) {
      throw conflict(`A coordination run is not possible in status: ${issue.status}`, { code: "coordination_issue_status" });
    }
    const readiness = (await issueService(tx as unknown as Db).listDependencyReadiness(companyId, [issueId], tx)).get(issueId);
    const blockerIds = readiness?.unresolvedBlockerIssueIds ?? [];
    if (!readiness || readiness.isDependencyReady || blockerIds.length === 0) {
      throw conflict("Nothing blocks this issue: an ordinary wake or comment starts its assignee", { code: "coordination_not_blocked" });
    }
    const [assignee] = await tx.select({ id: agents.id, companyId: agents.companyId, name: agents.name,
      reportsTo: agents.reportsTo, status: agents.status }).from(agents)
      .where(and(eq(agents.id, assigneeAgentId), eq(agents.companyId, companyId)));
    const invokability = await evaluateAgentInvokabilityFromDb(tx as unknown as Db, assignee);
    if (!invokability.invokable) {
      throw conflict("The issue's assignee cannot run now", { code: "coordination_assignee_not_invokable", reason: invokability.reason });
    }
    const [live] = await tx.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, [...LIVE_RUN_STATUSES]),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`)).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
    if (live) {
      throw conflict("A run of this issue is already live", { code: "coordination_run_active", runId: live.id, runStatus: live.status });
    }
    const [recent] = await tx.select({ id: activityLog.id }).from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
        eq(activityLog.action, COORDINATION_RUN_REQUESTED_ACTION),
        gt(activityLog.createdAt, new Date(Date.now() - DUPLICATE_REQUEST_MS)))).limit(1);
    if (recent) throw conflict("A coordination run was just requested for this issue", { code: "coordination_just_requested", requestId: recent.id });
    const named = new Set(input.otherChoiceInteractionIds ?? []);
    const cards = await pendingPersonCards(tx, companyId, [issueId, ...blockerIds]);
    const unnamed = cards.filter((card) => !named.has(card.interactionId));
    if (unnamed.length > 0) {
      throw conflict("A card already waits for a person on this issue or on its blocker. Do not ask twice for one choice: "
        + "if the choice is another one, name these cards in otherChoiceInteractionIds",
      { code: "coordination_card_pending", interactions: unnamed });
    }
    // The row the doors of the queue read again (verifyCoordinationRunWake), written before the wake.
    const activity = await logActivity(tx as unknown as Db, { companyId, actorType: actor.actorType, actorId: actor.actorId,
      agentId: actor.agentId, runId: actor.runId, action: COORDINATION_RUN_REQUESTED_ACTION, entityType: "issue", entityId: issueId, issueId,
      details: { identifier: issue.identifier, assigneeAgentId, reason: input.reason, unresolvedBlockerIssueIds: blockerIds,
        otherChoiceInteractionIds: cards.map((card) => card.interactionId) } });
    return { requestId: activity.id, assigneeAgentId, blockerIds, cards };
  });

  const { requestId, assigneeAgentId, blockerIds, cards } = admitted;
  let run: { id: string } | null = null;
  let failure: unknown = null;
  try {
    run = await input.wakeup(assigneeAgentId, {
      source: "automation", triggerDetail: "system", reason: COORDINATION_RUN_WAKE_REASON,
      payload: { issueId, coordinationRequestId: requestId }, idempotencyKey: `${COORDINATION_RUN_WAKE_REASON}:${requestId}`,
      requestedByActorType: actor.actorType, requestedByActorId: actor.actorId,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: COORDINATION_RUN_WAKE_REASON, source: "issue.coordination_run",
        [COORDINATION_RUN_KEY]: { requestId, reason: input.reason, requestedByAssignee: actor.agentId === assigneeAgentId,
          pendingInteractions: cards } },
      // One request, one run: merged with another wake it would lose its reason or bring it unbounded work.
      allowRunCoalescing: false,
      issueStateGuard: { statuses: COORDINATION_ISSUE_STATUSES, assigneeAgentId },
    });
  } catch (error) { failure = error; }
  if (!run) {
    await logActivity(db, { companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId, runId: actor.runId,
      action: COORDINATION_RUN_NOT_STARTED_ACTION, entityType: "issue", entityId: issueId, issueId, details: { requestId, assigneeAgentId } });
    if (failure) throw failure;
    throw conflict("The coordination run was not admitted; read the issue's wake diagnostics", { code: "coordination_not_admitted", requestId });
  }
  return { requestId, runId: run.id, assigneeAgentId, unresolvedBlockerIssueIds: blockerIds };
}

/**
 * Whether a wake or a queued run is a requested coordination run, so it may pass the issue's unresolved blockers: the
 * request's row exists for this issue and this agent, and the agent is still the assignee of an open issue. A retry the
 * server creates (a resource wait) keeps the context, and with it the request.
 */
export async function verifyCoordinationRunWake(db: Pick<Db, "select">, input: {
  companyId: string;
  issueId: string;
  agentId: string;
  contextSnapshot: Record<string, unknown> | null | undefined;
}): Promise<boolean> {
  const mark = readCoordinationRun(input.contextSnapshot);
  if (!mark || !isUuidLike(mark.requestId)) return false;
  const [request] = await db.select({ status: issues.status }).from(activityLog)
    .innerJoin(issues, and(eq(issues.companyId, activityLog.companyId), eq(issues.id, input.issueId)))
    .where(and(eq(activityLog.id, mark.requestId), eq(activityLog.companyId, input.companyId),
      eq(activityLog.entityType, "issue"), eq(activityLog.entityId, input.issueId),
      eq(activityLog.action, COORDINATION_RUN_REQUESTED_ACTION),
      sql`${activityLog.details}->>'assigneeAgentId' = ${input.agentId}`,
      eq(issues.assigneeAgentId, input.agentId))).limit(1);
  return Boolean(request && COORDINATION_ISSUE_STATUSES.includes(request.status));
}

/**
 * Whether a wake is a requested coordination run that will run in the bounded mode: verified, on an issue that still
 * has unresolved blockers. Such a run is not the task's next run. A recorded fresh continuation of the task neither
 * replaces it nor is taken by it, and stays pending until the blockers are gone.
 */
export async function isBoundedCoordinationRunWake(db: Db, input: Parameters<typeof verifyCoordinationRunWake>[1]): Promise<boolean> {
  if (!await verifyCoordinationRunWake(db, input)) return false;
  const readiness = (await issueService(db).listDependencyReadiness(input.companyId, [input.issueId], db)).get(input.issueId);
  return readiness?.isDependencyReady === false;
}

/** The same on a stored run: true for every run but a bounded coordination run (its retries keep the context). */
export function notBoundedCoordinationRun() {
  return sql`not (coalesce(${heartbeatRuns.contextSnapshot}->>'dependencyBlockedInteraction', '') = 'true'
    and ${heartbeatRuns.contextSnapshot}#>>'{coordinationRun,requestId}' is not null)`;
}
