// STUDIO-0128: the owner receives only decisions. What waits on a person is not a wait: it is routed or wakes someone.
//
// The facts. Production, 29 Nov - 1 Dec 2026: roles waited for a technical gesture of the owner (a pose, a command, a
// pull request to open) through a card or a task addressed to him, and nothing re-addressed it. TR-4174 ("make the
// Windows Unity update script available") and TR-4240 ("open the review request of the question-delivery fix") were
// `todo` tasks created by roles and assigned to the owner, each blocking another role's task (TR-3295, TR-4005; TR-4032
// in progress); they stayed one to two days. The blocker-attention piece (blocker-attention-wakes.ts) reads only tasks
// in `blocked`: a `todo` blocker held by a person in front of an `in_progress` task was never seen.
//
// The rules, per company in `interaction_resolver_governance.ownerAttention` (`enabled: false` switches all off):
// A. A card (question or confirmation) a role addresses to a person (`addresseeUserId`, or no addressee: the Board)
//    states its nature in `payload.nature`: `decision` or `technical_gesture`. The field lives in the payload because
//    every creation path (the route, the tools, a plugin acting for a role) carries the shared payload schema as it is;
//    a value outside the two is refused at creation, never dropped.
//    - `technical_gesture`: the server addresses the card to the company's technical-gesture role
//      (`technicalGestureAgentId`) BEFORE it is written, so the owner never has it, and says so on the task. Not routed,
//      the card staying with the person and the task saying why once per reason: no such setting; that role unknown,
//      not addressable, or the asker itself; the company caps cards to people only; the role refused as addressee.
//    - `decision`: the card stays with the person.
//    - no nature: the card stays with the person (nothing is lost), the task is marked "nature not stated", and the
//      CEO is woken on that mark at once to classify it (rule C without its delay).
//    Not concerned: Agent Chat questions (the conversation owner's), quality reviews, server-owned confirmations, and
//    cards the server writes itself (only issueThreadInteractionService.createFromRole plans a route).
// B. A task held by a person (assigned to a user), or by nobody in todo/backlog, not done nor cancelled, that blocks
//    an open task of a role for longer than `personBlockerAfterMinutes` (60), wakes the CEO once per task and state
//    (its status and assignees). A todo/backlog task a role created and gave to a person is a card without nature: the
//    CEO is woken with no delay. Left to blocker-attention-wakes.ts when that piece already woke a role for the same
//    blocker since its state began.
// C. A card to a person left unanswered beyond `unansweredCardAfterMinutes` (60), whatever its nature, wakes the CEO
//    once per card (a role may state `decision` for what is a gesture). Cards older than a week are not taken up: when
//    this piece is put in service, the CEO is not woken for the history.
// The delays: 60 minutes leaves the owner the time to answer a card he sees, and bounds a misdirected gesture to an
// hour and one CEO run, where the facts above waited for days.
// The CEO is woken as blocker-attention-wakes.ts does it: a notice on a task and a comment wake on that notice, keyed
// once (`owner_attention:card:<card>`, `owner_attention:blocker:<task>:<state>`); a refused wake is tried again after
// ten minutes with the same notice; at most five CEO wakes per company and pass. The notice says what to do: a real
// decision for the owner, leave it; a technical gesture or a question another role can answer, re-address it. A card
// is re-addressed with what exists: the CEO creates the same card on the task for that role, then withdraws the
// person's card with its reason (the `tasks:unblock` holder may withdraw a card on its line, STUDIO-0114); a task is
// assigned to that role. Never: an answer in the owner's place, his card closed by the server.
// STUDIO-0131: a CEO wake the queue keeps behind the live run of the task's assignee counts as woken (it is promoted
// after that run), and blocker-attention-wakes.ts stands down for a blocker state this piece woke the CEO for.
import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, isNotNull, isNull, like, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  activityLog, agentWakeupRequests, agents, authUsers, companies, issueRelations, issueThreadInteractions, issues, type Db,
} from "@paperclipai/db";
import { createIssueThreadInteractionSchema, type InteractionResolverGovernance, type IssueThreadInteraction } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { evaluateAgentAddressabilityFromDb, evaluateAgentInvokability } from "../agent-invokability.js";
import { authorizationService } from "../authorization.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { parseHeartbeatPolicy } from "../heartbeat/timer-policy.js";
import { issueService } from "../issues.js";
import { resolveInteractionPolicy } from "../issue-thread-interactions.js";
import { withPluginInteractionOrigin } from "../plugin-interaction-context.js";
import { agentLinkRow, issueLinkRow, keyValueRow, systemNoticePresentation, type NoticeMetadataRow } from "./notice-format.js";

export const OWNER_ATTENTION_SETTING = "ownerAttention";
export type OwnerCardNature = "decision" | "technical_gesture";
export const OWNER_ATTENTION_WAKE_REASON = "owner_attention";
/** One row per card a role addressed to a person: routed, not routed, or its nature not stated. */
export const OWNER_CARD_ROUTING_ACTION = "issue.owner_card_routing";
/** The CEO's wakes and notices for what waits on a person. */
export const OWNER_ATTENTION_ACTION = "issue.owner_attention_ceo_woken";
export const OWNER_ATTENTION_ACTOR_ID = "owner-attention";
export const OWNER_ATTENTION_CARD_DEFAULT_MINUTES = 60;
export const OWNER_ATTENTION_BLOCKER_DEFAULT_MINUTES = 60;
const CARD_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const REFUSED_WAKE_RETRY_MS = 10 * 60_000;
const MAX_WAKES_PER_PASS = 5;
const CARD_KINDS = ["ask_user_questions", "request_confirmation"] as const;
const CLOSED = ["done", "cancelled"];
/** The comment wake the queue starts for an agent on a task it is not assigned to (blocker-attention-wakes.ts). */
const COMMENT_WAKE_REASON = "issue_commented";
const DELIVERED_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed", "coalesced", "completed"];
/** Keys whose CEO wake was refused in this process: tried again, with the same notice, after the retry delay. */
const refusedAt = new Map<string, number>();

export const ownerAttentionCardKey = (interactionId: string) => `${OWNER_ATTENTION_WAKE_REASON}:card:${interactionId}`;
export function ownerAttentionBlockerKey(blocker: { id: string; status: string; assigneeUserId: string | null; assigneeAgentId: string | null }) {
  const state = createHash("sha256").update(JSON.stringify([blocker.status, blocker.assigneeUserId, blocker.assigneeAgentId]))
    .digest("hex").slice(0, 16);
  return `${OWNER_ATTENTION_WAKE_REASON}:blocker:${blocker.id}:${state}`;
}

export type OwnerAttentionWake = (agentId: string, input: {
  source: "automation";
  triggerDetail: "system";
  reason: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  requestedByActorType: "system";
  requestedByActorId: string;
  contextSnapshot: Record<string, unknown>;
  allowRunCoalescing: false;
}) => Promise<{ id: string; wakeupRequestId?: string | null } | null | undefined>;

/** The company's settings; null when the company switched the piece off. */
export function readOwnerAttentionSettings(governance: unknown) {
  const raw = governance && typeof governance === "object"
    ? (governance as Record<string, unknown>)[OWNER_ATTENTION_SETTING] : null;
  const settings = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (settings.enabled === false) return null;
  const minutes = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= 1 ? value : fallback;
  return {
    technicalGestureAgentId: typeof settings.technicalGestureAgentId === "string" && settings.technicalGestureAgentId
      ? settings.technicalGestureAgentId : null,
    cardAfterMs: minutes(settings.unansweredCardAfterMinutes, OWNER_ATTENTION_CARD_DEFAULT_MINUTES) * 60_000,
    blockerAfterMs: minutes(settings.personBlockerAfterMinutes, OWNER_ATTENTION_BLOCKER_DEFAULT_MINUTES) * 60_000,
  };
}

export type OwnerCardPlan =
  | { applies: false }
  | {
    applies: true;
    companyId: string;
    issueId: string;
    creatorAgentId: string;
    nature: OwnerCardNature | null;
    /** The card as it is written for the technical-gesture role. */
    route: { agentId: string; agentName: string; input: unknown } | null;
    notRouted: { reason: string; agentId?: string | null; detail?: string } | null;
  };

const NOT_CONCERNED: OwnerCardPlan = { applies: false };
const natureOf = (value: unknown): OwnerCardNature | null => value === "decision" || value === "technical_gesture" ? value : null;

/**
 * Rule A, before the card is written: whether a card a role writes is addressed to a person, its stated nature, and
 * for a technical gesture the card as it is written for the company's technical-gesture role.
 */
export async function planOwnerCardRoute(db: Db, input: {
  issue: { id: string; companyId: string };
  input: unknown;
  actorAgentId: string | null;
}): Promise<OwnerCardPlan> {
  if (!input.actorAgentId) return NOT_CONCERNED;
  const parsed = createIssueThreadInteractionSchema.safeParse(input.input);
  // An invalid card is refused by the creation itself, with its own message.
  if (!parsed.success) return NOT_CONCERNED;
  const card = parsed.data;
  if (card.kind !== "ask_user_questions" && card.kind !== "request_confirmation") return NOT_CONCERNED;
  if (card.addresseeAgentId) return NOT_CONCERNED;
  const payload = card.payload as unknown as Record<string, unknown>;
  if (payload.qualityReview || payload.toolAction !== undefined || payload.secretProposal !== undefined) return NOT_CONCERNED;
  const [row] = await db.select({ governance: companies.interactionResolverGovernance,
    conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId })
    .from(issues).innerJoin(companies, eq(companies.id, issues.companyId))
    .where(and(eq(issues.id, input.issue.id), eq(issues.companyId, input.issue.companyId)));
  // Agent Chat: the question is the conversation owner's.
  if (!row || (row.conversationAgentId && row.conversationUserId)) return NOT_CONCERNED;
  const settings = readOwnerAttentionSettings(row.governance);
  if (!settings) return NOT_CONCERNED;
  const nature = natureOf(payload.nature);
  const plan = { applies: true as const, companyId: input.issue.companyId, issueId: input.issue.id,
    creatorAgentId: input.actorAgentId, nature, route: null, notRouted: null };
  if (nature !== "technical_gesture") return plan;
  const agentId = settings.technicalGestureAgentId;
  if (!agentId) return { ...plan, notRouted: { reason: "no_technical_gesture_role" } };
  const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, input.issue.companyId), sql`${agents.id}::text = ${agentId}`));
  if (!agent) return { ...plan, notRouted: { reason: "technical_gesture_role_unknown", agentId } };
  if (agent.id === input.actorAgentId) return { ...plan, notRouted: { reason: "asker_is_technical_gesture_role", agentId } };
  if (!(await evaluateAgentAddressabilityFromDb(db, agent)).invokable) {
    return { ...plan, notRouted: { reason: "technical_gesture_role_not_addressable", agentId } };
  }
  // A role's card carries no resolver policy (the skill: agent-directed questions omit it); a company cap that keeps
  // such cards for people keeps this one too.
  const policy = resolveInteractionPolicy({ kind: card.kind, requested: undefined,
    governance: (row.governance ?? {}) as InteractionResolverGovernance, hasToolAction: false });
  if (policy.effectiveResolverPolicy === "human_only") {
    return { ...plan, notRouted: { reason: "company_keeps_cards_for_people", agentId } };
  }
  const routed: Record<string, unknown> = { ...(input.input as Record<string, unknown>), addresseeUserId: null, addresseeAgentId: agent.id };
  delete routed.addresseeWakeIssueId;
  delete routed.resolverPolicy;
  return { ...plan, route: { agentId: agent.id, agentName: agent.name, input: routed } };
}

function cardTitle(card: { title?: string | null; payload?: unknown }) {
  const payload = (card.payload ?? {}) as Record<string, unknown>;
  const questions = Array.isArray(payload.questions) ? payload.questions as Array<Record<string, unknown>> : [];
  const text = [card.title, payload.title, payload.prompt, questions[0]?.prompt]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  return (text ?? "untitled card").trim().replace(/\s+/g, " ").slice(0, 160);
}

function day(at: Date | null | undefined) {
  return at ? at.toISOString().replace(/\.\d{3}Z$/, "Z") : "an unknown time";
}

async function personName(db: Db, userId: string | null) {
  if (!userId) return "the Board";
  const [user] = await db.select({ name: authUsers.name }).from(authUsers).where(eq(authUsers.id, userId));
  return user?.name ? `${user.name}` : `the user ${userId}`;
}

/** A system notice on a task, outside a plugin's origin (a plugin acting for a role must not sign it). */
async function writeNotice(db: Db, issueId: string, notice: { tone: "info" | "warning"; title: string; body: string; rows: NoticeMetadataRow[] }) {
  return withPluginInteractionOrigin(undefined, () => issueService(db).addComment(issueId, notice.body, {}, {
    authorType: "system",
    presentation: systemNoticePresentation({ tone: notice.tone, title: notice.title }),
    metadata: { version: 1, sections: [{ title: notice.title.slice(0, 120), rows: notice.rows }] },
  }));
}

const withdrawHint = (issueId: string, cardId: string) =>
  `create the same card on this task for that role (\`addresseeAgentId\`, with \`payload.nature\`), then withdraw this `
  + `card with the reason (\`POST /api/issues/${issueId}/interactions/${cardId}/withdraw\`) so that the owner no longer has it`;

/**
 * Rule A, once the card is written: the notice on the task, once per card. Never fails the creation: the card exists.
 */
export async function recordOwnerCardRoute(db: Db, plan: OwnerCardPlan, card: IssueThreadInteraction) {
  if (!plan.applies || card.status !== "pending") return;
  try {
    const [prior] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
      eq(activityLog.companyId, plan.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, plan.issueId),
      eq(activityLog.action, OWNER_CARD_ROUTING_ACTION), sql`${activityLog.details}->>'interactionId' = ${card.id}`)).limit(1);
    if (prior) return;
    const say = (details: Record<string, unknown>) => logActivity(db, {
      companyId: plan.companyId, actorType: "system", actorId: OWNER_ATTENTION_ACTOR_ID, action: OWNER_CARD_ROUTING_ACTION,
      entityType: "issue", entityId: plan.issueId, issueId: plan.issueId,
      details: { interactionId: card.id, interactionKind: card.kind, creatorAgentId: plan.creatorAgentId, nature: plan.nature, ...details },
    });
    const [creator] = await db.select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.id, plan.creatorAgentId));
    const asker = creator?.name ?? "A role";
    const title = cardTitle(card);
    if (plan.route && card.addresseeAgentId === plan.route.agentId) {
      const comment = await writeNotice(db, plan.issueId, {
        tone: "info", title: `Technical gesture: card addressed to ${plan.route.agentName}`.slice(0, 120),
        body: `${asker} asked a person for a technical gesture: "${title}". The server addressed this card to `
          + `${plan.route.agentName}, the company's role for technical gestures, instead of the owner, who receives only `
          + `decisions. ${plan.route.agentName} is woken on the card; if the gesture needs a decision of the owner, it says so `
          + "in its answer.",
        rows: [agentLinkRow("Asked by", creator ?? null), agentLinkRow("Addressed to", { id: plan.route.agentId, name: plan.route.agentName }),
          keyValueRow("Nature", "technical_gesture")],
      });
      await say({ outcome: "routed", routedToAgentId: plan.route.agentId, commentId: comment.id });
      return;
    }
    const addressed = await personName(db, card.addresseeUserId ?? null);
    if (plan.nature === "technical_gesture") {
      const notRouted = plan.notRouted ?? { reason: "not_routed" };
      // Said once on the task for each reason; every card keeps its own row.
      const [said] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.companyId, plan.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, plan.issueId),
        eq(activityLog.action, OWNER_CARD_ROUTING_ACTION), sql`${activityLog.details}->>'outcome' = 'not_routed'`,
        sql`${activityLog.details}->>'reason' = ${notRouted.reason}`)).limit(1);
      const why: Record<string, string> = {
        no_technical_gesture_role: "the company names no role for technical gestures (`ownerAttention.technicalGestureAgentId`)",
        technical_gesture_role_unknown: "the role named for technical gestures is not an agent of the company",
        technical_gesture_role_not_addressable: "the role named for technical gestures cannot be addressed now",
        asker_is_technical_gesture_role: "the asker is itself the role for technical gestures",
        company_keeps_cards_for_people: "the company keeps such cards for people (its resolver cap)",
        refused: `the card addressed to that role was refused (${notRouted.detail ?? "no reason given"})`,
      };
      const comment = said ? null : await writeNotice(db, plan.issueId, {
        tone: "warning", title: "Technical gesture left with a person",
        body: `${asker} asked ${addressed} for a technical gesture: "${title}". The card stays with ${addressed} because `
          + `${why[notRouted.reason] ?? notRouted.reason}. Said once on this task for this reason.`,
        rows: [agentLinkRow("Asked by", creator ?? null), keyValueRow("Nature", "technical_gesture"), keyValueRow("Reason", notRouted.reason)],
      });
      await say({ outcome: "not_routed", reason: notRouted.reason, technicalGestureAgentId: notRouted.agentId ?? null,
        ...(notRouted.detail ? { detail: notRouted.detail } : {}), commentId: comment?.id ?? null });
      return;
    }
    if (plan.nature === null) {
      // The mark is the CEO's notice too: the review of rule C wakes the CEO on it at once.
      const comment = await writeNotice(db, plan.issueId, {
        tone: "warning", title: "Card to a person: nature not stated",
        body: `${asker} addressed the card "${title}" to ${addressed} without saying whether it is a decision for the owner `
          + "or a technical gesture a role can do (`payload.nature`: `decision` or `technical_gesture`). The card stays with "
          + `${addressed}. The CEO is woken on this notice to classify it, never to answer it: a real decision for the owner, `
          + `leave it; a technical gesture or a question another role can answer, ${withdrawHint(plan.issueId, card.id)}.`,
        rows: [agentLinkRow("Asked by", creator ?? null), keyValueRow("Nature", "not stated")],
      });
      await say({ outcome: "nature_missing", commentId: comment.id });
      await db.transaction(async tx => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.ownerAttention, JSON.stringify({ companyId: plan.companyId }));
      });
    }
  } catch (err) {
    logger.warn({ err, issueId: plan.issueId, interactionId: card.id }, "the notice of a card addressed to a person could not be written");
  }
}

type CompanyAgent = typeof agents.$inferSelect;
type TargetIssue = {
  id: string; companyId: string; identifier: string | null; title: string; status: string; parentId: string | null;
  projectId: string | null; assigneeAgentId: string | null; assigneeUserId: string | null; responsibleUserId: string | null;
};

function pickCeo(companyAgents: CompanyAgent[]) {
  const awake = (agent: CompanyAgent) => evaluateAgentInvokability(agent, companyAgents).invokable && parseHeartbeatPolicy(agent).wakeOnDemand;
  const ceos = companyAgents.filter(agent => agent.role.trim().toLowerCase() === "ceo")
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  return ceos.find(awake) ?? null;
}

/**
 * Rules B and C for one company: the CEO woken once for each card to a person left unanswered and each task held by a
 * person in front of a role's task. Returns the next time a pass is worth it.
 */
export async function reviewOwnerAttention(db: Db, deps: {
  wake: OwnerAttentionWake;
  /** Whether a pause tree hold covers the task now: the CEO is not woken on it meanwhile. */
  treeHoldActive?: (issueId: string) => Promise<boolean>;
}, opts: { companyId: string; now?: Date }) {
  const now = opts.now ?? new Date();
  const result = { woken: 0, alreadyWoken: 0, deferred: 0, failed: 0, retryAt: null as number | null };
  const retryAt = (at: number) => { result.retryAt = result.retryAt === null ? at : Math.min(result.retryAt, at); };
  const [company] = await db.select({ governance: companies.interactionResolverGovernance }).from(companies)
    .where(eq(companies.id, opts.companyId));
  const settings = company ? readOwnerAttentionSettings(company.governance) : null;
  if (!settings) return result;

  const companyAgents = await db.select().from(agents).where(eq(agents.companyId, opts.companyId));
  const agentsById = new Map(companyAgents.map(agent => [agent.id, agent]));
  const ceo = pickCeo(companyAgents);
  const access = authorizationService(db);
  const targetFields = { id: issues.id, companyId: issues.companyId, identifier: issues.identifier, title: issues.title,
    status: issues.status, parentId: issues.parentId, projectId: issues.projectId, assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId, responsibleUserId: issues.responsibleUserId };

  type Item = {
    key: string; target: TargetIssue; subjectIssueId: string; dueAt: number; commentId: string | null;
    notice: (ceo: CompanyAgent) => Promise<{ title: string; body: string; rows: NoticeMetadataRow[] }>;
    details: Record<string, unknown>;
  };
  const items: Item[] = [];

  // C. Cards a role addressed to a person, still waiting.
  const cards = await db.select({ card: issueThreadInteractions, issue: targetFields }).from(issueThreadInteractions)
    .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, issueThreadInteractions.companyId)))
    .where(and(eq(issueThreadInteractions.companyId, opts.companyId), eq(issueThreadInteractions.status, "pending"),
      inArray(issueThreadInteractions.kind, [...CARD_KINDS]), isNotNull(issueThreadInteractions.createdByAgentId),
      isNull(issueThreadInteractions.addresseeAgentId),
      gte(issueThreadInteractions.createdAt, new Date(now.getTime() - CARD_MAX_AGE_MS)),
      notInArray(issues.status, CLOSED), isNull(issues.hiddenAt),
      or(isNull(issues.conversationAgentId), isNull(issues.conversationUserId)),
      sql`${issueThreadInteractions.payload}->'qualityReview' is null`,
      sql`${issueThreadInteractions.payload}->'toolAction' is null`,
      sql`${issueThreadInteractions.payload}->'secretProposal' is null`))
    .orderBy(asc(issueThreadInteractions.createdAt)).limit(50);
  const marks = new Map<string, string | null>();
  if (cards.length) {
    const rows = await db.select({ details: activityLog.details }).from(activityLog).where(and(
      eq(activityLog.companyId, opts.companyId), eq(activityLog.action, OWNER_CARD_ROUTING_ACTION),
      sql`${activityLog.details}->>'outcome' = 'nature_missing'`,
      sql`${activityLog.details}->>'interactionId' in (${sql.join(cards.map(row => sql`${row.card.id}`), sql`, `)})`));
    for (const row of rows) {
      const details = (row.details ?? {}) as Record<string, unknown>;
      marks.set(String(details.interactionId), typeof details.commentId === "string" ? details.commentId : null);
    }
  }
  for (const { card, issue } of cards) {
    const marked = marks.has(card.id);
    const payload = (card.payload ?? {}) as unknown as Record<string, unknown>;
    const nature = natureOf(payload.nature);
    const asker = card.createdByAgentId ? agentsById.get(card.createdByAgentId) : undefined;
    const title = cardTitle(card);
    const addressed = () => personName(db, card.addresseeUserId ?? null);
    items.push({
      key: ownerAttentionCardKey(card.id), target: issue, subjectIssueId: issue.id,
      dueAt: card.createdAt.getTime() + (marked ? 0 : settings.cardAfterMs), commentId: marks.get(card.id) ?? null,
      details: { scope: "card", interactionId: card.id, nature, natureMissingMark: marked },
      notice: async woken => ({
        title: "Card to a person unanswered: the CEO reviews it",
        body: `The card "${title}" that ${asker?.name ?? "a role"} addressed to ${await addressed()} `
          + `on this task has had no answer since ${day(card.createdAt)}${nature ? ` (stated as ${nature === "decision"
            ? "a decision" : "a technical gesture"})` : " (its nature not stated)"}. ${woken.name}, you are woken once to `
          + "review it, never to answer it in the owner's place: a real decision for the owner, leave it; a technical "
          + `gesture or a question another role can answer, ${withdrawHint(issue.id, card.id)}.`,
        rows: [agentLinkRow("Woken role", woken), agentLinkRow("Asked by", asker ?? null), keyValueRow("Card", title),
          keyValueRow("Nature", nature ?? "not stated"), keyValueRow("Waiting since", day(card.createdAt))],
      }),
    });
  }

  // B. Tasks held by a person, or by nobody in todo/backlog, in front of an open task of a role.
  const dependent = alias(issues, "owner_attention_dependent");
  const edges = await db.select({
    blocker: { ...targetFields, createdByAgentId: issues.createdByAgentId, createdAt: issues.createdAt },
    relationCreatedAt: issueRelations.createdAt,
    blocked: { id: dependent.id, companyId: dependent.companyId, identifier: dependent.identifier, title: dependent.title,
      status: dependent.status, parentId: dependent.parentId, projectId: dependent.projectId, assigneeAgentId: dependent.assigneeAgentId,
      assigneeUserId: dependent.assigneeUserId, responsibleUserId: dependent.responsibleUserId },
  }).from(issues)
    .innerJoin(issueRelations, and(eq(issueRelations.companyId, issues.companyId), eq(issueRelations.issueId, issues.id),
      eq(issueRelations.type, "blocks")))
    .innerJoin(dependent, and(eq(dependent.id, issueRelations.relatedIssueId), eq(dependent.companyId, issueRelations.companyId)))
    .where(and(eq(issues.companyId, opts.companyId), notInArray(issues.status, CLOSED), isNull(issues.hiddenAt),
      or(isNotNull(issues.assigneeUserId), and(isNull(issues.assigneeAgentId), inArray(issues.status, ["todo", "backlog"]))),
      notInArray(dependent.status, CLOSED), isNull(dependent.hiddenAt), isNotNull(dependent.assigneeAgentId)))
    .orderBy(asc(issues.id), asc(dependent.identifier), asc(dependent.id)).limit(200);
  const byBlocker = new Map<string, typeof edges>();
  for (const edge of edges) byBlocker.set(edge.blocker.id, [...byBlocker.get(edge.blocker.id) ?? [], edge]);
  for (const blockerEdges of byBlocker.values()) {
    const blocker = blockerEdges[0]!.blocker;
    const blocked = blockerEdges.map(edge => edge.blocked);
    const since = new Date(Math.max(blocker.createdAt.getTime(), Math.min(...blockerEdges.map(edge => edge.relationCreatedAt.getTime()))));
    // A task a role made for a person instead of a card: a card without nature, no delay.
    const roleMadeForPerson = Boolean(blocker.createdByAgentId && blocker.assigneeUserId && ["todo", "backlog"].includes(blocker.status));
    const creator = blocker.createdByAgentId ? agentsById.get(blocker.createdByAgentId) : undefined;
    const holder = async () => blocker.assigneeUserId ? `held by ${await personName(db, blocker.assigneeUserId)}` : "held by nobody";
    const label = (issue: { identifier: string | null; title: string }) => `${issue.identifier ?? "task"} "${issue.title}"`;
    items.push({
      key: ownerAttentionBlockerKey(blocker), target: blocked[0]!, subjectIssueId: blocker.id,
      dueAt: since.getTime() + (roleMadeForPerson ? 0 : settings.blockerAfterMs), commentId: null,
      details: { scope: "blocker", blockerIssueId: blocker.id, blockerStatus: blocker.status, blockerAssigneeUserId: blocker.assigneeUserId,
        blockedIssueIds: blocked.map(issue => issue.id), roleMadeForPerson, since: since.toISOString() },
      notice: async woken => ({
        title: "Task held by a person blocks a role: the CEO reviews it",
        body: `${label(blocker)} is \`${blocker.status}\`, ${await holder()}, and blocks ${blocked.slice(0, 5).map(label).join(", ")}`
          + `${blocked.length > 5 ? " and more" : ""} (since ${day(since)}). ${roleMadeForPerson
            ? `${creator?.name ?? "A role"} created it and gave it to a person without a card stating its nature. ` : ""}`
          + `${woken.name}, you are woken once for this, never to do the owner's part: a real decision for the owner, `
          + "leave it; a technical gesture or a question another role can answer, assign that task to the role that can do "
          + "it and say why on it.",
        rows: [agentLinkRow("Woken role", woken), issueLinkRow("Held task", blocker), issueLinkRow("Blocked task", blocked[0]),
          keyValueRow("Held since", day(since))],
      }),
    });
  }
  if (items.length === 0) return result;

  // Once per key: a CEO wake already delivered ends it; a notice already written is reused.
  const keys = [...new Set(items.map(item => item.key))];
  const said = await db.select({ details: activityLog.details }).from(activityLog).where(and(
    eq(activityLog.companyId, opts.companyId), eq(activityLog.action, OWNER_ATTENTION_ACTION),
    sql`${activityLog.details}->>'key' in (${sql.join(keys.map(key => sql`${key}`), sql`, `)})`)).orderBy(asc(activityLog.createdAt));
  const history = new Map<string, Array<Record<string, unknown>>>();
  for (const row of said) {
    const details = (row.details ?? {}) as Record<string, unknown>;
    history.set(String(details.key), [...history.get(String(details.key)) ?? [], details]);
  }
  const say = (item: Item, details: Record<string, unknown>) => logActivity(db, {
    companyId: opts.companyId, actorType: "system", actorId: OWNER_ATTENTION_ACTOR_ID, action: OWNER_ATTENTION_ACTION,
    entityType: "issue", entityId: item.subjectIssueId, issueId: item.subjectIssueId,
    details: { key: item.key, targetIssueId: item.target.id, ...item.details, ...details },
  });

  let wokenThisPass = 0;
  for (const item of items.sort((a, b) => a.dueAt - b.dueAt)) {
    const past = history.get(item.key) ?? [];
    if (past.some(details => details.outcome === "woken")) { result.alreadyWoken += 1; continue; }
    if (now.getTime() < item.dueAt) { retryAt(item.dueAt); continue; }
    const lastRefused = refusedAt.get(item.key);
    if (lastRefused !== undefined && lastRefused + REFUSED_WAKE_RETRY_MS > now.getTime()) {
      result.deferred += 1; retryAt(lastRefused + REFUSED_WAKE_RETRY_MS); continue;
    }
    if (wokenThisPass >= MAX_WAKES_PER_PASS) { retryAt(now.getTime() + 60_000); continue; }
    if (item.details.scope === "blocker") {
      // The blocker-attention piece already woke a role for this blocker in this state: that role has it.
      const [handled] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, opts.companyId),
        // STUDIO-0131: a wake kept behind a live run reads `issue_execution_deferred` (then `issue_execution_promoted`)
        // as its reason; its payload keeps the piece's `mutation`.
        or(eq(agentWakeupRequests.reason, "blocker_attention"), sql`${agentWakeupRequests.payload}->>'mutation' = 'blocker_attention'`),
        // A wake for one state carries that state's key; a wake of a role for several states (STUDIO-0127) carries
        // `blocker_attention:role:…` and lists the state keys it covers in its payload.
        or(like(agentWakeupRequests.idempotencyKey, `blocker_attention:blocker:${item.subjectIssueId}:%`),
          sql`exists (select 1 from jsonb_array_elements_text(case when jsonb_typeof(${agentWakeupRequests.payload}->'stateKeys') = 'array'
            then ${agentWakeupRequests.payload}->'stateKeys' else '[]'::jsonb end) as state_key
            where state_key like ${`blocker_attention:blocker:${item.subjectIssueId}:%`})`),
        inArray(agentWakeupRequests.status, DELIVERED_WAKE_STATUSES),
        gte(agentWakeupRequests.requestedAt, new Date(String(item.details.since))))).limit(1);
      if (handled) { result.alreadyWoken += 1; continue; }
    }
    if (deps.treeHoldActive && await deps.treeHoldActive(item.target.id)) { result.deferred += 1; continue; }
    if (!ceo) {
      if (!past.some(details => details.outcome === "no_ceo")) await say(item, { outcome: "no_ceo" });
      result.deferred += 1;
      continue;
    }
    const readable = (await access.decide({
      actor: { type: "agent", agentId: ceo.id, companyId: opts.companyId, onBehalfOfUserId: item.target.responsibleUserId ?? null },
      action: "issue:read",
      resource: { type: "issue", companyId: opts.companyId, issueId: item.target.id, projectId: item.target.projectId,
        parentIssueId: item.target.parentId, assigneeAgentId: item.target.assigneeAgentId, assigneeUserId: item.target.assigneeUserId,
        status: item.target.status },
    })).allowed;
    if (!readable) {
      if (!past.some(details => details.outcome === "ceo_cannot_read")) await say(item, { outcome: "ceo_cannot_read", ceoAgentId: ceo.id });
      result.deferred += 1;
      continue;
    }
    let commentId = item.commentId
      ?? past.map(details => details.commentId).find((id): id is string => typeof id === "string") ?? null;
    try {
      if (!commentId) {
        commentId = (await writeNotice(db, item.target.id, { tone: "warning", ...(await item.notice(ceo)) })).id;
        await say(item, { outcome: "noticed", commentId, ceoAgentId: ceo.id });
      }
    } catch (err) {
      logger.warn({ err, key: item.key }, "the notice for the CEO could not be written; the next pass tries again");
      result.failed += 1;
      continue;
    }
    const ownerAttention = { key: item.key, ...item.details };
    let run: Awaited<ReturnType<OwnerAttentionWake>> = null;
    try {
      run = await deps.wake(ceo.id, {
        source: "automation", triggerDetail: "system", reason: OWNER_ATTENTION_WAKE_REASON,
        payload: { issueId: item.target.id, commentId, mutation: OWNER_ATTENTION_WAKE_REASON, ownerAttention },
        idempotencyKey: item.key,
        requestedByActorType: "system", requestedByActorId: OWNER_ATTENTION_ACTOR_ID,
        contextSnapshot: { issueId: item.target.id, taskId: item.target.id, wakeReason: COMMENT_WAKE_REASON, commentId,
          wakeCommentId: commentId, source: "issue.comment", ownerAttention },
        // One review per run: merged into another wake, the notice would be the only trace of it.
        allowRunCoalescing: false,
      });
    } catch (err) {
      logger.warn({ err, key: item.key, ceoAgentId: ceo.id }, "the CEO could not be woken; the next pass tries again");
      result.failed += 1;
      continue;
    }
    // STUDIO-0131: bench of studio.39, 2 Dec 2026. The queue returns no run for a wake it keeps behind the live run of
    // the task's assignee; that wake is admitted and is promoted after that run (the drain no longer retires it as a
    // former owner's message). It counts as the CEO's wake: read as refused, it was sent again ten minutes later.
    const [kept] = run ? [] : await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, opts.companyId), eq(agentWakeupRequests.agentId, ceo.id),
      eq(agentWakeupRequests.idempotencyKey, item.key), eq(agentWakeupRequests.status, "deferred_issue_execution"),
      sql`${agentWakeupRequests.payload}->>'mutation' = ${OWNER_ATTENTION_WAKE_REASON}`)).limit(1);
    if (!run && kept) {
      refusedAt.delete(item.key);
      await say(item, { outcome: "woken", commentId, ceoAgentId: ceo.id, runId: null, wakeupRequestId: kept.id,
        keptBehindLiveRun: true });
      wokenThisPass += 1;
      result.woken += 1;
      continue;
    }
    if (!run) {
      refusedAt.set(item.key, now.getTime());
      if (!past.some(details => details.outcome === "deferred")) await say(item, { outcome: "deferred", commentId, ceoAgentId: ceo.id });
      result.deferred += 1;
      retryAt(now.getTime() + REFUSED_WAKE_RETRY_MS);
      continue;
    }
    refusedAt.delete(item.key);
    await say(item, { outcome: "woken", commentId, ceoAgentId: ceo.id, runId: run.id, wakeupRequestId: run.wakeupRequestId ?? null });
    wokenThisPass += 1;
    result.woken += 1;
  }
  return result;
}
