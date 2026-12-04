import express from "express";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { pushRoutes } from "../routes/push.js";
import { webPushSubscriptionStore } from "../services/web-push-store.js";
import { fabricatedSubscriber, writeVapidKeysFile } from "./helpers/web-push-fixtures.js";

/** STUDIO-0140: the Web Push routes of the installed app. */
const owner = { type: "board", userId: "owner", source: "session", isInstanceAdmin: false, companyIds: ["company-1"],
  memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }] };

function app(root: string, actor: Record<string, unknown>) {
  const testApp = express();
  testApp.use(express.json());
  testApp.use((req, _res, next) => { (req as any).actor = actor; next(); });
  testApp.use("/api", pushRoutes({ instanceRoot: root }));
  testApp.use(errorHandler);
  return testApp;
}

describe("push routes", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "paperclip-push-routes-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("answers 503 push not configured without the VAPID file and stores nothing", async () => {
    const subscriber = fabricatedSubscriber();
    const response = await request(app(root, owner)).get("/api/push/public-key").expect(503);
    expect(response.body.error).toBe("push not configured");
    await request(app(root, owner)).post("/api/push/subscriptions")
      .send({ companyId: "company-1", subscription: { endpoint: subscriber.endpoint, keys: subscriber.keys } }).expect(503);
    expect(await webPushSubscriptionStore({ instanceRoot: root }).list()).toEqual([]);
  });

  it("serves the public key, saves the caller's subscription and deletes only the caller's own", async () => {
    const keys = await writeVapidKeysFile(root);
    const response = await request(app(root, owner)).get("/api/push/public-key").expect(200);
    expect(response.body).toEqual({ publicKey: keys.publicKey });
    expect(JSON.stringify(response.body)).not.toContain(keys.privateKey);

    const subscriber = fabricatedSubscriber();
    await request(app(root, owner)).post("/api/push/subscriptions")
      .send({ companyId: "company-1", subscription: { endpoint: subscriber.endpoint, expirationTime: null, keys: subscriber.keys } })
      .expect(201, { subscribed: true });
    const store = webPushSubscriptionStore({ instanceRoot: root });
    expect((await store.list()).map(({ userId, companyId, endpoint }) => ({ userId, companyId, endpoint })))
      .toEqual([{ userId: "owner", companyId: "company-1", endpoint: subscriber.endpoint }]);

    const intruder = { ...owner, userId: "someone-else" };
    await request(app(root, intruder)).delete("/api/push/subscriptions").send({ endpoint: subscriber.endpoint }).expect(200, { removed: false });
    expect(await store.list()).toHaveLength(1);
    await request(app(root, owner)).delete("/api/push/subscriptions").send({ endpoint: subscriber.endpoint }).expect(200, { removed: true });
    expect(await store.list()).toEqual([]);
  });

  it("refuses anonymous callers, agents, another company, viewers, unknown push hosts and malformed keys", async () => {
    await writeVapidKeysFile(root);
    const subscriber = fabricatedSubscriber();
    const body = { companyId: "company-1", subscription: { endpoint: subscriber.endpoint, keys: subscriber.keys } };
    await request(app(root, { type: "none", source: "none" })).get("/api/push/public-key").expect(403);
    await request(app(root, { type: "none", source: "none" })).post("/api/push/subscriptions").send(body).expect(403);
    await request(app(root, { type: "agent", agentId: "agent-1", companyId: "company-1", source: "agent_key" }))
      .post("/api/push/subscriptions").send(body).expect(403);
    await request(app(root, { type: "agent", agentId: "agent-1", companyId: "company-1", source: "agent_key" }))
      .delete("/api/push/subscriptions").send({ endpoint: subscriber.endpoint }).expect(403);
    await request(app(root, owner)).post("/api/push/subscriptions").send({ ...body, companyId: "company-2" }).expect(403);
    await request(app(root, { ...owner, memberships: [{ companyId: "company-1", membershipRole: "viewer", status: "active" }] }))
      .post("/api/push/subscriptions").send(body).expect(403);
    await request(app(root, owner)).post("/api/push/subscriptions")
      .send({ ...body, subscription: { ...body.subscription, endpoint: "https://collector.example.test/push" } }).expect(400);
    await request(app(root, owner)).post("/api/push/subscriptions")
      .send({ ...body, subscription: { ...body.subscription, keys: { p256dh: "AAAA", auth: subscriber.keys.auth } } }).expect(400);
    await request(app(root, owner)).post("/api/push/subscriptions").send({ companyId: "company-1" }).expect(400);
    expect(await webPushSubscriptionStore({ instanceRoot: root }).list()).toEqual([]);
  });
});
