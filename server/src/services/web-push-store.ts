import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { base64UrlDecode, isValidVapidKeyPair, type PushSubscriptionKeys, type VapidKeys } from "./web-push.js";

/**
 * STUDIO-0140: Web Push storage is two files of the instance, no database table.
 *  - `<instance>/secrets/web-push-vapid.json` (0600): the VAPID pair. The server
 *    only reads it; it is created once by `server/scripts/create-web-push-keys.mjs`.
 *    No file, no push: nothing is created at startup or on demand.
 *  - `<instance>/push/subscriptions.json` (0600): one entry per endpoint, written
 *    through a temporary file and a rename.
 */

export const VAPID_KEYS_FILE = "web-push-vapid.json";
export const SUBSCRIPTIONS_FILE = "subscriptions.json";

export function webPushVapidKeysPath(instanceRoot = resolvePaperclipInstanceRoot()): string {
  return path.join(instanceRoot, "secrets", VAPID_KEYS_FILE);
}

export function webPushSubscriptionsPath(instanceRoot = resolvePaperclipInstanceRoot()): string {
  return path.join(instanceRoot, "push", SUBSCRIPTIONS_FILE);
}

function isPushSubject(value: unknown): value is string {
  return typeof value === "string" && /^(mailto:\S+@\S+|https:\/\/\S+)$/.test(value);
}

/** The VAPID pair, or null when push is not configured (no file, or a file that does not read). */
export async function readVapidKeys(instanceRoot?: string): Promise<VapidKeys | null> {
  let raw: string;
  try {
    raw = await readFile(webPushVapidKeysPath(instanceRoot), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const keys = { publicKey: parsed.publicKey, privateKey: parsed.privateKey, subject: parsed.subject };
    if (typeof keys.publicKey !== "string" || typeof keys.privateKey !== "string" || !isPushSubject(keys.subject)) return null;
    const pair = keys as VapidKeys;
    return isValidVapidKeyPair(pair) ? pair : null;
  } catch {
    return null;
  }
}

export type StoredPushSubscription = {
  endpoint: string;
  userId: string;
  companyId: string;
  keys: PushSubscriptionKeys;
  createdAt: string;
};

type SubscriptionsFile = { version: 1; subscriptions: Record<string, StoredPushSubscription> };

function isStoredSubscription(value: unknown): value is StoredPushSubscription {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  const keys = row.keys as Record<string, unknown> | undefined;
  return typeof row.endpoint === "string" && typeof row.userId === "string" && typeof row.companyId === "string"
    && typeof row.createdAt === "string" && !!keys && typeof keys.p256dh === "string" && typeof keys.auth === "string";
}

/** Shape checks for a subscription sent by a browser. */
export function validPushSubscriptionKeys(keys: PushSubscriptionKeys): boolean {
  try {
    const p256dh = base64UrlDecode(keys.p256dh);
    const auth = base64UrlDecode(keys.auth);
    return p256dh.length === 65 && p256dh[0] === 0x04 && auth.length === 16;
  } catch {
    return false;
  }
}

// Push services of the browsers that can install the app. An endpoint elsewhere is
// refused, so a stored subscription cannot make the server post to any host.
const PUSH_SERVICE_HOST_SUFFIXES = [
  "push.apple.com",
  "fcm.googleapis.com",
  "push.services.mozilla.com",
  "notify.windows.com",
];

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_SERVICE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

// One write queue per file for the whole process: the routes and the notifier
// each build a store, and their writes must still not interleave.
const writeQueues = new Map<string, Promise<unknown>>();

export function webPushSubscriptionStore(options: { instanceRoot?: string; now?: () => Date } = {}) {
  const filePath = () => webPushSubscriptionsPath(options.instanceRoot);

  async function load(): Promise<SubscriptionsFile> {
    let raw: string;
    try {
      raw = await readFile(filePath(), "utf8");
    } catch {
      return { version: 1, subscriptions: {} };
    }
    try {
      const parsed = JSON.parse(raw) as { subscriptions?: Record<string, unknown> };
      const subscriptions: Record<string, StoredPushSubscription> = {};
      for (const [endpoint, row] of Object.entries(parsed.subscriptions ?? {})) {
        if (isStoredSubscription(row) && row.endpoint === endpoint) subscriptions[endpoint] = row;
      }
      return { version: 1, subscriptions };
    } catch {
      return { version: 1, subscriptions: {} };
    }
  }

  async function save(file: SubscriptionsFile): Promise<void> {
    const target = filePath();
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Serialise writers in this process so no update is lost between read and rename. */
  function update<T>(change: (file: SubscriptionsFile) => T): Promise<T> {
    const key = filePath();
    const next = (writeQueues.get(key) ?? Promise.resolve()).then(async () => {
      const file = await load();
      const result = change(file);
      await save(file);
      return result;
    });
    const settled = next.catch(() => undefined);
    writeQueues.set(key, settled);
    void settled.then(() => { if (writeQueues.get(key) === settled) writeQueues.delete(key); });
    return next;
  }

  return {
    list: async (): Promise<StoredPushSubscription[]> => {
      await writeQueues.get(filePath());
      return Object.values((await load()).subscriptions);
    },
    /** Save or replace the subscription of this endpoint. */
    upsert: (input: { endpoint: string; userId: string; companyId: string; keys: PushSubscriptionKeys }) =>
      update((file) => {
        const entry: StoredPushSubscription = {
          endpoint: input.endpoint,
          userId: input.userId,
          companyId: input.companyId,
          keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
          createdAt: (options.now?.() ?? new Date()).toISOString(),
        };
        file.subscriptions[input.endpoint] = entry;
        return entry;
      }),
    /** Remove an endpoint; with `userId`, only when it belongs to that user. */
    remove: (endpoint: string, filter: { userId?: string } = {}) =>
      update((file) => {
        const current = file.subscriptions[endpoint];
        if (!current || (filter.userId !== undefined && current.userId !== filter.userId)) return false;
        delete file.subscriptions[endpoint];
        return true;
      }),
  };
}

export type WebPushSubscriptionStore = ReturnType<typeof webPushSubscriptionStore>;
