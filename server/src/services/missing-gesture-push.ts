import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, issues } from "@paperclipai/db";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { logger } from "../middleware/logger.js";
import { boardActorFor } from "./decision-push.js";
import { subscribeAllCompanyLiveEvents } from "./live-events.js";
import { sendWebPush } from "./web-push.js";
import { readVapidKeys, webPushSubscriptionStore, type StoredPushSubscription } from "./web-push-store.js";

/**
 * A task whose title starts with "[Geste manquant]" is a piece the infrastructure
 * role cannot do alone. When such a task is created, or an open task is renamed
 * that way, the company's board members get one notification on their devices,
 * on the same subscriptions and keys as the decision notifications.
 *
 *  - Once per task, also across restarts: the tasks already notified are kept in
 *    `<instance>/push/missing-gesture-sent.json` (ids and times only).
 *  - Nothing for a task that is done, cancelled or hidden, or without the VAPID file.
 *  - No reminder here, and the badge is left as it is.
 *
 * Fed by the activity events of the tasks (created or updated), after commit; a
 * failure is logged (counts and status codes only) and never reaches the request.
 */

export const MISSING_GESTURE_TITLE_PREFIX = "[geste manquant]";
export const MISSING_GESTURE_PUSH_TITLE = "Pièce manquante";
export const MISSING_GESTURE_SENT_FILE = "missing-gesture-sent.json";

const BODY_MAX = 180;
const CLOSED_STATUSES = new Set(["done", "cancelled"]);

export function isMissingGestureTitle(title: string | null | undefined): boolean {
  return typeof title === "string" && title.trimStart().toLowerCase().startsWith(MISSING_GESTURE_TITLE_PREFIX);
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
}

export function missingGesturePushPayload(issue: { id: string; identifier: string | null; title: string }, issuePrefix: string) {
  const rest = issue.title.trimStart().slice(MISSING_GESTURE_TITLE_PREFIX.length).replace(/^[\s:·–-]+/u, "").trim();
  const label = issue.identifier ?? issue.id;
  return {
    title: MISSING_GESTURE_PUSH_TITLE,
    body: truncate(rest ? `${label} · ${rest}` : label, BODY_MAX),
    url: `/${issuePrefix}/issues/${label}`,
    tag: `missing-gesture-${issue.id}`,
  };
}

export function missingGestureSentPath(instanceRoot = resolvePaperclipInstanceRoot()): string {
  return path.join(instanceRoot, "push", MISSING_GESTURE_SENT_FILE);
}

type SentFile = { version: 1; issues: Record<string, string> };

// One queue for the whole process, so two events of the same task cannot both claim it.
let claimQueue: Promise<unknown> = Promise.resolve();

/** Record the task as notified; false when it already was. */
export function claimMissingGesturePush(issueId: string, options: { instanceRoot?: string; now?: () => Date } = {}): Promise<boolean> {
  const run = claimQueue.then(async () => {
    const target = missingGestureSentPath(options.instanceRoot);
    let file: SentFile = { version: 1, issues: {} };
    try {
      const parsed = JSON.parse(await readFile(target, "utf8")) as { issues?: Record<string, unknown> };
      for (const [id, at] of Object.entries(parsed.issues ?? {})) if (typeof at === "string") file.issues[id] = at;
    } catch { /* No file yet, or one that does not read: start a new list. */ }
    if (file.issues[issueId]) return false;
    file = { version: 1, issues: { ...file.issues, [issueId]: (options.now?.() ?? new Date()).toISOString() } };
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return true;
  });
  claimQueue = run.catch(() => undefined);
  return run;
}

export type MissingGesturePushOutcome = { configured: boolean; recipients: number; sent: number; failed: number; removed: number; skipped?: string };

export async function deliverMissingGesturePush(
  db: Db,
  companyId: string,
  issueId: string,
  options: { instanceRoot?: string; fetchImpl?: typeof fetch } = {},
): Promise<MissingGesturePushOutcome> {
  const outcome: MissingGesturePushOutcome = { configured: false, recipients: 0, sent: 0, failed: 0, removed: 0 };
  const vapid = await readVapidKeys(options.instanceRoot);
  if (!vapid) return outcome;
  outcome.configured = true;
  const [issue] = await db.select({ id: issues.id, companyId: issues.companyId, identifier: issues.identifier, title: issues.title,
    status: issues.status, hiddenAt: issues.hiddenAt, issuePrefix: companies.issuePrefix })
    .from(issues).innerJoin(companies, eq(companies.id, issues.companyId))
    .where(eq(issues.id, issueId)).limit(1);
  if (!issue || issue.companyId !== companyId || !isMissingGestureTitle(issue.title)) return { ...outcome, skipped: "not_missing_gesture" };
  if (CLOSED_STATUSES.has(issue.status) || issue.hiddenAt) return { ...outcome, skipped: "closed" };

  const store = webPushSubscriptionStore({ instanceRoot: options.instanceRoot });
  const byUser = new Map<string, StoredPushSubscription[]>();
  for (const subscription of await store.list()) {
    if (subscription.companyId !== companyId) continue;
    byUser.set(subscription.userId, [...(byUser.get(subscription.userId) ?? []), subscription]);
  }
  const recipients: StoredPushSubscription[][] = [];
  for (const [userId, subscriptions] of byUser) if (await boardActorFor(db, companyId, userId)) recipients.push(subscriptions);
  if (recipients.length === 0) return outcome;
  if (!await claimMissingGesturePush(issue.id, { instanceRoot: options.instanceRoot })) return { ...outcome, skipped: "already_sent" };

  outcome.recipients = recipients.length;
  const payload = missingGesturePushPayload(issue, issue.issuePrefix);
  for (const subscription of recipients.flat()) {
    try {
      const result = await sendWebPush(subscription, payload, vapid, { ttlSeconds: 24 * 60 * 60, urgency: "high", fetchImpl: options.fetchImpl });
      if (result.ok) outcome.sent += 1;
      else {
        outcome.failed += 1;
        if (result.gone && await store.remove(subscription.endpoint)) outcome.removed += 1;
        logger.warn({ status: result.status }, "missing gesture push refused by the push service");
      }
    } catch (error) {
      outcome.failed += 1;
      logger.warn({ errorName: error instanceof Error ? error.name : typeof error }, "missing gesture push could not be sent");
    }
  }
  logger.info({ recipients: outcome.recipients, sent: outcome.sent, failed: outcome.failed, removed: outcome.removed }, "missing gesture push delivered");
  return outcome;
}

const inflight = new Set<Promise<unknown>>();

/** Start the push for a task after its activity was published; never throws. */
export function queueMissingGesturePush(db: Db, companyId: string, issueId: string): void {
  const task = deliverMissingGesturePush(db, companyId, issueId).catch((error) => {
    logger.warn({ errorName: error instanceof Error ? error.name : typeof error }, "missing gesture push failed");
  });
  inflight.add(task);
  void task.finally(() => inflight.delete(task));
}

/** Tests: wait for every queued push. */
export async function flushMissingGesturePushes(): Promise<void> {
  while (inflight.size > 0) await Promise.all([...inflight]);
}

/** Listen to the task activity of every company; returns the unsubscribe function. */
export function subscribeMissingGesturePushes(db: Db, canRun: () => boolean = () => true): () => void {
  return subscribeAllCompanyLiveEvents((event) => {
    if (event.type !== "activity.logged" || !canRun()) return;
    const payload = event.payload as { action?: unknown; entityType?: unknown; entityId?: unknown } | undefined;
    if (payload?.entityType !== "issue" || typeof payload.entityId !== "string") return;
    if (payload.action !== "issue.created" && payload.action !== "issue.updated") return;
    queueMissingGesturePush(db, event.companyId, payload.entityId);
  });
}
