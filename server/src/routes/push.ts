import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { badRequest } from "../errors.js";
import {
  isAllowedPushEndpoint,
  readVapidKeys,
  validPushSubscriptionKeys,
  webPushSubscriptionStore,
} from "../services/web-push-store.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

/**
 * STUDIO-0140: Web Push for the installed app. A signed-in board person reads
 * the public key, saves the subscription of this device for one company, and
 * removes it. Without the VAPID file (created once by
 * server/scripts/create-web-push-keys.mjs) every route answers 503.
 */

const subscriptionBody = z.object({
  companyId: z.string().min(1).max(200),
  subscription: z.object({
    endpoint: z.string().url().max(2048),
    keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
  }).passthrough(),
});

const deleteBody = z.object({ endpoint: z.string().url().max(2048) });

function boardUserId(req: Request, res: Response): string | null {
  assertBoard(req);
  if (!req.actor.userId) {
    res.status(403).json({ error: "Board user context required" });
    return null;
  }
  return req.actor.userId;
}

function notConfigured(res: Response) {
  res.status(503).json({ error: "push not configured", code: "push_not_configured" });
}

export function pushRoutes(options: { instanceRoot?: string } = {}) {
  const router = Router();
  const store = () => webPushSubscriptionStore({ instanceRoot: options.instanceRoot });

  router.get("/push/public-key", async (req, res) => {
    if (!boardUserId(req, res)) return;
    const keys = await readVapidKeys(options.instanceRoot);
    if (!keys) { notConfigured(res); return; }
    res.set("Cache-Control", "no-store");
    res.json({ publicKey: keys.publicKey });
  });

  router.post("/push/subscriptions", async (req, res) => {
    const userId = boardUserId(req, res);
    if (!userId) return;
    const parsed = subscriptionBody.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid push subscription");
    const { companyId, subscription } = parsed.data;
    assertCompanyAccess(req, companyId);
    if (!await readVapidKeys(options.instanceRoot)) { notConfigured(res); return; }
    if (!isAllowedPushEndpoint(subscription.endpoint)) throw badRequest("Push endpoint is not a known push service");
    if (!validPushSubscriptionKeys(subscription.keys)) throw badRequest("Invalid push subscription keys");
    await store().upsert({ endpoint: subscription.endpoint, userId, companyId, keys: subscription.keys });
    res.status(201).json({ subscribed: true });
  });

  router.delete("/push/subscriptions", async (req, res) => {
    const userId = boardUserId(req, res);
    if (!userId) return;
    const parsed = deleteBody.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid push subscription");
    // Only the caller's own entry is removed; another person's endpoint is left as it is.
    const removed = await store().remove(parsed.data.endpoint, { userId });
    res.json({ removed });
  });

  return router;
}
