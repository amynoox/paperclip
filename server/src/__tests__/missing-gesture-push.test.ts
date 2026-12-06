import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { authUsers, companies, companyMemberships, createDb, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "./helpers/embedded-postgres.js";
import { decryptWebPushBody, fabricatedSubscriber, writeVapidKeysFile } from "./helpers/web-push-fixtures.js";
import {
  deliverMissingGesturePush,
  flushMissingGesturePushes,
  isMissingGestureTitle,
  missingGestureSentPath,
  subscribeMissingGesturePushes,
} from "../services/missing-gesture-push.js";
import { publishLiveEvent } from "../services/live-events.js";
import { webPushSubscriptionStore } from "../services/web-push-store.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";

/**
 * A task titled "[Geste manquant] ..." notifies the company's board devices once:
 * "Pièce manquante", the identifier and the title without the prefix, a tap opens
 * the task. Fabricated keys; the push service is a stub.
 */
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping missing gesture push tests: ${support.reason}`);

describe("missing gesture title", () => {
  it("matches the prefix whatever the case and the leading spaces, and nothing else", () => {
    expect(isMissingGestureTitle("[Geste manquant] Ouvrir le port")).toBe(true);
    expect(isMissingGestureTitle("   [GESTE MANQUANT]Ouvrir le port")).toBe(true);
    expect(isMissingGestureTitle("[geste manquant]")).toBe(true);
    expect(isMissingGestureTitle("Geste manquant : ouvrir le port")).toBe(false);
    expect(isMissingGestureTitle("Ouvrir le port [Geste manquant]")).toBe(false);
    expect(isMissingGestureTitle("[Geste] manquant")).toBe(false);
    expect(isMissingGestureTitle(null)).toBe(false);
  });
});

describeEmbeddedPostgres("missing gesture push", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let home: string;
  const sent: Array<{ endpoint: string; body: Uint8Array; headers: Record<string, string> }> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-missing-gesture-push-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "paperclip-missing-gesture-home-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    sent.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ endpoint: String(url), body: init!.body as Uint8Array, headers: init!.headers as Record<string, string> });
      return new Response(null, { status: 201 });
    }));
  });

  afterEach(async () => {
    await flushMissingGesturePushes();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL client_min_messages = warning`);
      await tx.execute(sql`TRUNCATE TABLE companies CASCADE`);
      await tx.execute(sql`TRUNCATE TABLE "user" CASCADE`);
    });
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const prefix = `G${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    const owner = `owner-${companyId}`;
    const outsider = `outsider-${companyId}`;
    await db.insert(companies).values({ id: companyId, name: "Push fixture", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    for (const userId of [owner, outsider]) {
      await db.insert(authUsers).values({ id: userId, name: userId, email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    }
    await db.insert(companyMemberships).values({ companyId, principalId: owner, principalType: "user", status: "active", membershipRole: "owner" });
    return { companyId, prefix, owner, outsider, number: 0 };
  }

  async function addIssue(f: Awaited<ReturnType<typeof seed>>, title: string, status = "todo") {
    const id = randomUUID();
    f.number += 1;
    await db.insert(issues).values({ id, companyId: f.companyId, identifier: `${f.prefix}-${f.number}`, title, status, priority: "high" });
    return { id, identifier: `${f.prefix}-${f.number}` };
  }

  async function subscribe(companyId: string, userId: string) {
    const subscriber = fabricatedSubscriber();
    await webPushSubscriptionStore().upsert({ endpoint: subscriber.endpoint, userId, companyId, keys: subscriber.keys });
    return subscriber;
  }

  it("sends one notification per board device with the short French text and the task link", async () => {
    const f = await seed();
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    const phone = await subscribe(f.companyId, f.owner);
    const homeScreenApp = await subscribe(f.companyId, f.owner);
    const issue = await addIssue(f, "[Geste manquant] Ouvrir le port du lanceur sur WORKER-2");

    const outcome = await deliverMissingGesturePush(db, f.companyId, issue.id);
    expect(outcome).toMatchObject({ configured: true, recipients: 1, sent: 2, failed: 0 });
    expect(sent.map((entry) => entry.endpoint).sort()).toEqual([phone.endpoint, homeScreenApp.endpoint].sort());
    const toPhone = sent.find((entry) => entry.endpoint === phone.endpoint)!;
    expect(toPhone.headers.Urgency).toBe("high");
    expect(JSON.parse(decryptWebPushBody(toPhone.body, phone).toString())).toEqual({
      title: "Pièce manquante",
      body: `${issue.identifier} · Ouvrir le port du lanceur sur WORKER-2`,
      url: `/${f.prefix}/issues/${issue.identifier}`,
      tag: `missing-gesture-${issue.id}`,
    });
    // The record of sent tasks carries ids and times only.
    const record = JSON.parse(await readFile(missingGestureSentPath(), "utf8"));
    expect(Object.keys(record.issues)).toEqual([issue.id]);
  });

  it("sends once per task, also after a restart that re-reads the record", async () => {
    const f = await seed();
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    await subscribe(f.companyId, f.owner);
    const issue = await addIssue(f, "[Geste manquant] Signer l'accès");

    const results = await Promise.all([1, 2, 3].map(() => deliverMissingGesturePush(db, f.companyId, issue.id)));
    expect(results.map((result) => result.sent).sort()).toEqual([0, 0, 1]);
    // A later update of the same task (new status, edited title) sends nothing more.
    await db.update(issues).set({ status: "in_progress", title: "[Geste manquant] Signer l'accès (relance)" }).where(eq(issues.id, issue.id));
    expect(await deliverMissingGesturePush(db, f.companyId, issue.id)).toMatchObject({ sent: 0, skipped: "already_sent" });
    expect(sent).toHaveLength(1);
  });

  it("matches whatever the case and the leading spaces", async () => {
    const f = await seed();
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    const phone = await subscribe(f.companyId, f.owner);
    const issue = await addIssue(f, "   [GESTE MANQUANT]: poser la clé");
    expect(await deliverMissingGesturePush(db, f.companyId, issue.id)).toMatchObject({ sent: 1 });
    expect(JSON.parse(decryptWebPushBody(sent[0]!.body, phone).toString()).body).toBe(`${issue.identifier} · poser la clé`);
  });

  it("sends nothing for an ordinary title, a closed or cancelled task, or without the keys", async () => {
    const f = await seed();
    await subscribe(f.companyId, f.owner);
    const missing = await addIssue(f, "[Geste manquant] Sans clés");
    expect(await deliverMissingGesturePush(db, f.companyId, missing.id)).toMatchObject({ configured: false, sent: 0 });

    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    const ordinary = await addIssue(f, "Ouvrir le port du lanceur");
    const done = await addIssue(f, "[Geste manquant] Déjà fait", "done");
    const cancelled = await addIssue(f, "[Geste manquant] Abandonné", "cancelled");
    expect(await deliverMissingGesturePush(db, f.companyId, ordinary.id)).toMatchObject({ sent: 0, skipped: "not_missing_gesture" });
    expect(await deliverMissingGesturePush(db, f.companyId, done.id)).toMatchObject({ sent: 0, skipped: "closed" });
    expect(await deliverMissingGesturePush(db, f.companyId, cancelled.id)).toMatchObject({ sent: 0, skipped: "closed" });
    expect(sent).toHaveLength(0);
  });

  it("does not reach a device of someone outside the board (negative control)", async () => {
    const f = await seed();
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    const outsiderPhone = await subscribe(f.companyId, f.outsider);
    const ownerPhone = await subscribe(f.companyId, f.owner);
    const issue = await addIssue(f, "[Geste manquant] Ouvrir le pare-feu");
    // With only the outsider subscribed, nothing goes out and the task stays unclaimed.
    await webPushSubscriptionStore().remove(ownerPhone.endpoint);
    expect(await deliverMissingGesturePush(db, f.companyId, issue.id)).toMatchObject({ recipients: 0, sent: 0 });
    expect(sent).toHaveLength(0);
    // Once the owner's phone is back, the owner gets it, the outsider still not.
    await webPushSubscriptionStore().upsert({ endpoint: ownerPhone.endpoint, userId: f.owner, companyId: f.companyId, keys: ownerPhone.keys });
    expect(await deliverMissingGesturePush(db, f.companyId, issue.id)).toMatchObject({ recipients: 1, sent: 1 });
    expect(sent.map((entry) => entry.endpoint)).toEqual([ownerPhone.endpoint]);
    expect(sent.map((entry) => entry.endpoint)).not.toContain(outsiderPhone.endpoint);
  });

  it("is fed by task creation and renaming events, and not by other activity", async () => {
    const f = await seed();
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    await subscribe(f.companyId, f.owner);
    let enabled = true;
    const unsubscribe = subscribeMissingGesturePushes(db, () => enabled);
    try {
      const created = await addIssue(f, "[Geste manquant] Créée ainsi");
      const renamed = await addIssue(f, "Ticket ordinaire");
      const commented = await addIssue(f, "[Geste manquant] Seulement commentée");
      const standby = await addIssue(f, "[Geste manquant] Vue par la veille");

      publishLiveEvent({ companyId: f.companyId, type: "activity.logged", payload: { action: "issue.created", entityType: "issue", entityId: created.id } });
      publishLiveEvent({ companyId: f.companyId, type: "activity.logged", payload: { action: "issue.comment_added", entityType: "issue", entityId: commented.id } });
      await flushMissingGesturePushes();
      expect(sent).toHaveLength(1);

      await db.update(issues).set({ title: "[Geste manquant] Renommée" }).where(eq(issues.id, renamed.id));
      publishLiveEvent({ companyId: f.companyId, type: "activity.logged", payload: { action: "issue.updated", entityType: "issue", entityId: renamed.id } });
      await flushMissingGesturePushes();
      expect(sent).toHaveLength(2);

      enabled = false;
      publishLiveEvent({ companyId: f.companyId, type: "activity.logged", payload: { action: "issue.created", entityType: "issue", entityId: standby.id } });
      await flushMissingGesturePushes();
      expect(sent).toHaveLength(2);
    } finally {
      unsubscribe();
    }
  });
});
