import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships, instanceUserRoles } from "@paperclipai/db";
import { attentionCardKind, type AttentionItem, type AttentionSourceKind } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import type { AuthorizationActor } from "./authorization.js";
import { sendWebPush } from "./web-push.js";
import { readVapidKeys, webPushSubscriptionStore, type StoredPushSubscription } from "./web-push-store.js";

/**
 * STUDIO-0140: one notification titled "BlackBird" for each new decision that
 * waits for a person, with that person's Inbox count on the app icon.
 *
 * "Waits for the person" is the Inbox badge rule itself (STUDIO-0136): the new
 * row is looked up in that person's For you feed and must be what the feed's
 * `decisionCount` counts, an obligation lead whose card is a decision
 * (`countsAsReaderDecision`); the badge is that same `decisionCount`. A new
 * question with no owner sits in the Unassigned view, which no badge counts; an
 * approval with no owner is in the Inbox of every person who can answer it
 * (STUDIO-0192). Both ring each of those persons, with their own count. A card
 * addressed to an agent (even one that cannot run), one for another person, a
 * problem card, or one the person cannot read sends nothing. Without the VAPID
 * file nothing is read or sent.
 *
 * Fire-and-forget after commit: a failure is logged (counts and status codes
 * only, never keys, endpoints or payloads) and never reaches the request that
 * created the decision.
 */

export const DECISION_PUSH_TITLE = "BlackBird";

export type DecisionPushRef = {
  sourceKind: Extract<AttentionSourceKind, "issue_thread_interaction" | "approval">;
  subjectId: string;
};

export type DecisionPushPayload = {
  title: string;
  body: string;
  url: string;
  tag: string;
  badgeCount: number;
};

export type DecisionPushOutcome = {
  configured: boolean;
  recipients: number;
  sent: number;
  failed: number;
  removed: number;
};

const BODY_MAX = 180;

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
}

/**
 * STUDIO-0136: the rule of the attention feed's `decisionCount` for one row of
 * one view of that person's feed (each view already leaves out archived,
 * snoozed, personally hidden and automatic cards): counted once, as the lead of
 * its obligation, and only when its card is a decision, not a problem.
 */
export function countsAsReaderDecision(item: AttentionItem, view: readonly AttentionItem[]): boolean {
  const lead = item.obligationLeadId ? view.find((row) => row.id === item.obligationLeadId) ?? item : item;
  return lead === item && attentionCardKind(item) === "decision";
}

export function decisionPushPayload(item: AttentionItem, badgeCount: number): DecisionPushPayload {
  const identifier = item.relatedIssue?.identifier ?? item.subject.identifier ?? null;
  const title = (item.subject.title ?? item.whyNow ?? "New decision").trim();
  return {
    title: DECISION_PUSH_TITLE,
    body: truncate(identifier ? `${identifier} · ${title}` : title, BODY_MAX),
    url: item.subject.href ?? item.relatedIssue?.href ?? "/",
    tag: `decision-${item.subject.id}`,
    badgeCount: Math.max(0, Math.trunc(badgeCount)),
  };
}

export async function boardActorFor(db: Db, companyId: string, userId: string): Promise<AuthorizationActor | null> {
  if (userId === "local-board") return { type: "board", userId, isInstanceAdmin: true, source: "local_implicit" };
  const [membership] = await db.select({ role: companyMemberships.membershipRole }).from(companyMemberships)
    .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId), eq(companyMemberships.status, "active")))
    .limit(1);
  const [admin] = await db.select({ id: instanceUserRoles.id }).from(instanceUserRoles)
    .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
    .limit(1);
  if (!membership && !admin) return null;
  return {
    type: "board",
    userId,
    source: "session",
    isInstanceAdmin: Boolean(admin),
    companyIds: membership ? [companyId] : [],
    memberships: membership ? [{ companyId, membershipRole: membership.role, status: "active" }] : [],
  };
}

/** A viewer of the company reads its cards and answers none (routes/authz.ts). */
function canAnswer(actor: AuthorizationActor): boolean {
  return actor.isInstanceAdmin === true || actor.memberships?.some((membership) => membership.membershipRole !== "viewer") === true;
}

export async function deliverDecisionPush(
  db: Db,
  companyId: string,
  ref: DecisionPushRef,
  options: { instanceRoot?: string; fetchImpl?: typeof fetch } = {},
): Promise<DecisionPushOutcome> {
  const outcome: DecisionPushOutcome = { configured: false, recipients: 0, sent: 0, failed: 0, removed: 0 };
  const vapid = await readVapidKeys(options.instanceRoot);
  if (!vapid) return outcome;
  outcome.configured = true;
  const store = webPushSubscriptionStore({ instanceRoot: options.instanceRoot });
  const byUser = new Map<string, StoredPushSubscription[]>();
  for (const subscription of await store.list()) {
    if (subscription.companyId !== companyId) continue;
    byUser.set(subscription.userId, [...(byUser.get(subscription.userId) ?? []), subscription]);
  }
  if (byUser.size === 0) return outcome;

  // Loaded here, not at module scope: the attention service reaches most services,
  // and the services that create decisions import this module.
  const { attentionService } = await import("./attention.js");
  const attention = attentionService(db);
  for (const [userId, subscriptions] of byUser) {
    const actor = await boardActorFor(db, companyId, userId);
    if (!actor) continue;
    // The full read, not summaryOnly: the official summary read leaves card titles out,
    // and the notification names the card.
    const read = (view: "mine" | "unassigned") => attention.list(companyId, { userId, actor, view, all: true, allowUnscopedAll: true });
    const isNew = (row: AttentionItem) => row.sourceKind === ref.sourceKind && row.subject.id === ref.subjectId;
    const feed = await read("mine");
    let rows = feed.items;
    if (!rows.some(isNew) && canAnswer(actor)) rows = (await read("unassigned")).items;
    const item = rows.find(isNew);
    if (!item || !countsAsReaderDecision(item, rows)) continue;
    outcome.recipients += 1;
    const payload = decisionPushPayload(item, feed.decisionCount ?? 0);
    for (const subscription of subscriptions) {
      try {
        const result = await sendWebPush(subscription, payload, vapid, { ttlSeconds: 24 * 60 * 60, urgency: "high", fetchImpl: options.fetchImpl });
        if (result.ok) outcome.sent += 1;
        else {
          outcome.failed += 1;
          if (result.gone && await store.remove(subscription.endpoint)) outcome.removed += 1;
          logger.warn({ status: result.status }, "decision push refused by the push service");
        }
      } catch (error) {
        outcome.failed += 1;
        logger.warn({ errorName: error instanceof Error ? error.name : typeof error }, "decision push could not be sent");
      }
    }
  }
  if (outcome.recipients > 0) {
    logger.info({ recipients: outcome.recipients, sent: outcome.sent, failed: outcome.failed, removed: outcome.removed }, "decision push delivered");
  }
  return outcome;
}

const inflight = new Set<Promise<unknown>>();

/** Start the push for a new decision after its transaction committed; never throws. */
export function queueDecisionPush(db: Db, companyId: string, ref: DecisionPushRef): void {
  const task = deliverDecisionPush(db, companyId, ref).catch((error) => {
    logger.warn({ errorName: error instanceof Error ? error.name : typeof error }, "decision push failed");
  });
  inflight.add(task);
  void task.finally(() => inflight.delete(task));
}

/** Tests: wait for every queued decision push. */
export async function flushDecisionPushes(): Promise<void> {
  while (inflight.size > 0) await Promise.all([...inflight]);
}
