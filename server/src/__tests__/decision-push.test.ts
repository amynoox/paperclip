import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, issueApprovals, issueThreadInteractions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "./helpers/embedded-postgres.js";
import { decryptWebPushBody, fabricatedSubscriber, writeVapidKeysFile } from "./helpers/web-push-fixtures.js";
import { deliverDecisionPush, flushDecisionPushes } from "../services/decision-push.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { approvalService } from "../services/approvals.js";
import { attentionService } from "../services/attention.js";
import { webPushSubscriptionStore, webPushVapidKeysPath } from "../services/web-push-store.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";

/**
 * STUDIO-0140: a new decision waiting for a person sends one notification to
 * each of that person's devices, titled BlackBird, with that person's Inbox count
 * (STUDIO-0136 decisionCount) as badge. Fabricated keys; the push service is a stub.
 */
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping decision push tests: ${support.reason}`);

const questionPayload = {
  version: 1 as const,
  questions: [{ id: "go", prompt: "Go ahead?", selectionMode: "single" as const, options: [{ id: "yes", label: "Yes" }] }],
};

describeEmbeddedPostgres("decision push", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let home: string;
  const sent: Array<{ endpoint: string; body: Uint8Array; headers: Record<string, string> }> = [];
  const statusByEndpoint = new Map<string, number>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-decision-push-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "paperclip-decision-push-home-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    sent.length = 0;
    statusByEndpoint.clear();
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const endpoint = String(url);
      sent.push({ endpoint, body: init!.body as Uint8Array, headers: init!.headers as Record<string, string> });
      return new Response(null, { status: statusByEndpoint.get(endpoint) ?? 201 });
    }));
  });

  afterEach(async () => {
    await flushDecisionPushes();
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
    const prefix = `P${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    const owner = `owner-${companyId}`;
    const other = `other-${companyId}`;
    const workerId = randomUUID();
    const reviewerId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Push fixture", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    for (const userId of [owner, other]) {
      await db.insert(authUsers).values({ id: userId, name: userId, email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner" });
    }
    await db.insert(agents).values([workerId, reviewerId].map((id, index) => ({
      id, companyId, name: index ? "Reviewer" : "Worker", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    })));
    await db.insert(issues).values({ id: issueId, companyId, identifier: `${prefix}-1`, title: "Release build", status: "in_progress",
      priority: "medium", assigneeAgentId: workerId });
    // One decision already waits for the owner.
    await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "ask_user_questions", status: "pending",
      continuationPolicy: "wake_assignee", createdByAgentId: workerId, title: "Earlier question", addresseeUserId: owner, payload: questionPayload });
    return { companyId, prefix, owner, other, workerId, reviewerId, issueId };
  }

  async function subscribe(companyId: string, userId: string, status = 201) {
    const subscriber = fabricatedSubscriber();
    statusByEndpoint.set(subscriber.endpoint, status);
    await webPushSubscriptionStore().upsert({ endpoint: subscriber.endpoint, userId, companyId, keys: subscriber.keys });
    return subscriber;
  }

  function read(subscriber: ReturnType<typeof fabricatedSubscriber>) {
    return JSON.parse(decryptWebPushBody(sent.find((entry) => entry.endpoint === subscriber.endpoint)!.body, subscriber).toString());
  }

  it("sends one BlackBird notification per device of the addressee with the Inbox decision count, and drops a gone device", async () => {
    const f = await seed();
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    const phone = await subscribe(f.companyId, f.owner);
    const oldTablet = await subscribe(f.companyId, f.owner, 410);
    const otherPhone = await subscribe(f.companyId, f.other);

    const card = await issueThreadInteractionService(db).create({ id: f.issueId, companyId: f.companyId },
      { kind: "ask_user_questions", title: "Ship the build?", addresseeUserId: f.owner, payload: questionPayload }, { userId: "local-board" });
    await flushDecisionPushes();

    // The other person cannot see a card addressed to the owner: nothing for them.
    expect(sent.map((entry) => entry.endpoint).sort()).toEqual([phone.endpoint, oldTablet.endpoint].sort());
    const expectedCount = (await attentionService(db).summary(f.companyId, { userId: f.owner, actor: { type: "board", userId: f.owner, source: "session" } })).decisionCount;
    expect(expectedCount).toBe(2);
    const toPhone = sent.find((entry) => entry.endpoint === phone.endpoint)!;
    expect(toPhone.headers.Urgency).toBe("high");
    expect(Number(toPhone.headers.TTL)).toBeGreaterThan(0);
    expect(JSON.parse(decryptWebPushBody(toPhone.body, phone).toString())).toEqual({
      title: "BlackBird",
      body: `${f.prefix}-1 · Ship the build?`,
      url: `/${f.prefix}/issues/${f.prefix}-1#interaction-${card.id}`,
      tag: `decision-${card.id}`,
      badgeCount: expectedCount,
    });
    // 410 from the push service: that device is forgotten, the others stay.
    expect((await webPushSubscriptionStore().list()).map((row) => row.endpoint).sort()).toEqual([phone.endpoint, otherPhone.endpoint].sort());
  });

  it("sends nothing for a card addressed to an agent", async () => {
    const f = await seed();
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    await subscribe(f.companyId, f.owner);
    const card = await issueThreadInteractionService(db).create({ id: f.issueId, companyId: f.companyId },
      { kind: "ask_user_questions", title: "Reviewer, go?", addresseeAgentId: f.reviewerId, payload: questionPayload }, { agentId: f.workerId });
    await flushDecisionPushes();
    expect(sent).toEqual([]);
    // The Inbox rule itself, not only the shortcut at creation, leaves it out.
    expect(await deliverDecisionPush(db, f.companyId, { sourceKind: "issue_thread_interaction", subjectId: card.id }))
      .toEqual({ configured: true, recipients: 0, sent: 0, failed: 0, removed: 0 });
    expect(sent).toEqual([]);
  });

  // STUDIO-0038 accepts a card addressed to a paused agent. The feed then lists it for the person who
  // created the work, but it waits for the agent: no phone rings and the badge does not count it.
  it("sends nothing and counts nothing for a card addressed to a paused agent, still listed for the person", async () => {
    const f = await seed();
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    await subscribe(f.companyId, f.owner);
    await db.update(agents).set({ status: "paused", pausedAt: new Date() }).where(eq(agents.id, f.reviewerId));
    // Its own task: a second question of the worker on the first one would replace the earlier question.
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: f.companyId, identifier: `${f.prefix}-2`, title: "Review the build",
      status: "in_progress", priority: "medium", assigneeAgentId: f.workerId, createdByUserId: f.owner });
    const card = await issueThreadInteractionService(db).create({ id: issueId, companyId: f.companyId },
      { kind: "ask_user_questions", title: "Reviewer, go?", addresseeAgentId: f.reviewerId, payload: questionPayload }, { agentId: f.workerId });
    await flushDecisionPushes();
    expect(sent).toEqual([]);

    const actor = { type: "board" as const, userId: f.owner, source: "session" as const };
    const feed = await attentionService(db).list(f.companyId, { userId: f.owner, actor, view: "mine", all: true, allowUnscopedAll: true });
    expect(feed.items.find((item) => item.subject.id === card.id)?.resolverAudience?.addresseeAgentId).toBe(f.reviewerId);
    // Only the earlier question, addressed to the owner.
    expect(feed.decisionCount).toBe(1);
    expect((await attentionService(db).summary(f.companyId, { userId: f.owner, actor })).decisionCount).toBe(1);
  });

  it("sends nothing and creates no key without the VAPID file", async () => {
    const f = await seed();
    await subscribe(f.companyId, f.owner);
    const card = await issueThreadInteractionService(db).create({ id: f.issueId, companyId: f.companyId },
      { kind: "ask_user_questions", title: "Ship the build?", addresseeUserId: f.owner, payload: questionPayload }, { userId: "local-board" });
    await flushDecisionPushes();
    expect(card.status).toBe("pending");
    expect(sent).toEqual([]);
    expect(await deliverDecisionPush(db, f.companyId, { sourceKind: "issue_thread_interaction", subjectId: card.id }))
      .toEqual({ configured: false, recipients: 0, sent: 0, failed: 0, removed: 0 });
    await expect(import("node:fs/promises").then((fs) => fs.stat(webPushVapidKeysPath()))).rejects.toThrow();
  });

  // STUDIO-0140 on the official attention audiences: an ownerless approval waits in the Inbox of every
  // person who can answer it (STUDIO-0192), so it rings and counts for each of them. Once the company has
  // a default decision owner, an approval is that person's and rings only them.
  it("notifies every person who can answer a new approval, each with their own count, then only its owner", async () => {
    const f = await seed();
    const reader = `reader-${f.companyId}`;
    await db.insert(authUsers).values({ id: reader, name: reader, email: `${reader}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalId: reader, principalType: "user", status: "active", membershipRole: "viewer" });
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    const ownerPhone = await subscribe(f.companyId, f.owner);
    const otherPhone = await subscribe(f.companyId, f.other);
    // A viewer reads the card and cannot answer it: nothing for them.
    await subscribe(f.companyId, reader);
    const ownerless = await approvalService(db).create(f.companyId, { type: "hire_agent", status: "pending", payload: { name: "Writer" } });
    await flushDecisionPushes();
    expect(sent.map((entry) => entry.endpoint).sort()).toEqual([ownerPhone.endpoint, otherPhone.endpoint].sort());
    // The count of the Inbox badge: the approval for both, and the earlier question, which is the owner's only.
    expect(read(ownerPhone)).toMatchObject({ title: "BlackBird", tag: `decision-${ownerless!.id}`, badgeCount: 2 });
    expect(read(otherPhone)).toMatchObject({ title: "BlackBird", tag: `decision-${ownerless!.id}`, badgeCount: 1 });
    sent.length = 0;

    await db.update(companies).set({ defaultDecisionOwnerUserId: f.owner }).where(eq(companies.id, f.companyId));
    const approval = await approvalService(db).create(f.companyId, { type: "hire_agent", status: "pending", payload: { name: "Designer" } });
    await flushDecisionPushes();
    expect(sent.map((entry) => entry.endpoint)).toEqual([ownerPhone.endpoint]);
    // The earlier question and both approvals, now all the owner's.
    expect(read(ownerPhone)).toMatchObject({ title: "BlackBird", tag: `decision-${approval!.id}`, badgeCount: 3 });
  });

  it("names the hire and cites its task, with the count of the reader's own Inbox list (STUDIO-0192)", async () => {
    const f = await seed();
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    const phone = await subscribe(f.companyId, f.owner);
    const received = () => JSON.parse(decryptWebPushBody(sent.at(-1)!.body, phone).toString());
    const approval = await approvalService(db).create(f.companyId, { type: "hire_agent", status: "pending", payload: { name: "Designer", title: "Product designer" } });
    await flushDecisionPushes();
    expect(received()).toMatchObject({ body: "Hire agent · Designer" });

    await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: f.issueId, approvalId: approval!.id });
    await deliverDecisionPush(db, f.companyId, { sourceKind: "approval", subjectId: approval!.id });
    const mine = await attentionService(db).list(f.companyId, { userId: f.owner, view: "mine", actor: { type: "board", source: "session", userId: f.owner,
      companyIds: [f.companyId], isInstanceAdmin: false, memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }] } });
    expect(mine.items).toHaveLength(2);
    expect(received()).toMatchObject({ body: `${f.prefix}-1 · Hire agent · Designer`, url: `/${f.prefix}/approvals/${approval!.id}`, badgeCount: mine.items.length });
  });

  it("never fails the creation of the decision when the push service is unreachable", async () => {
    const f = await seed();
    await writeVapidKeysFile(resolvePaperclipInstanceRoot());
    await subscribe(f.companyId, f.owner);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    const card = await issueThreadInteractionService(db).create({ id: f.issueId, companyId: f.companyId },
      { kind: "ask_user_questions", title: "Ship the build?", addresseeUserId: f.owner, payload: questionPayload }, { userId: "local-board" });
    await flushDecisionPushes();
    expect(card.status).toBe("pending");
    expect((await webPushSubscriptionStore().list())).toHaveLength(1);
  });
});
