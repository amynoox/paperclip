import { execFile } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createVapidJwt,
  encryptWebPushPayload,
  sendWebPush,
  vapidAuthorizationHeader,
} from "../services/web-push.js";
import {
  isAllowedPushEndpoint,
  readVapidKeys,
  webPushSubscriptionStore,
  webPushSubscriptionsPath,
  webPushVapidKeysPath,
} from "../services/web-push-store.js";
import { decryptWebPushBody, fabricatedSubscriber, fabricatedVapidKeys, writeVapidKeysFile } from "./helpers/web-push-fixtures.js";

const run = promisify(execFile);
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/create-web-push-keys.mjs");

/** STUDIO-0140: Web Push built on node:crypto, tested with fabricated keys only. */
describe("VAPID (RFC 8292)", () => {
  it("signs an ES256 JWT for the push service origin that verifies with the public key", () => {
    const keys = fabricatedVapidKeys("mailto:owner@example.test");
    const jwt = createVapidJwt(keys, "https://web.push.apple.com", { nowSeconds: 1_800_000_000 });
    const [header, claims, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({
      aud: "https://web.push.apple.com", exp: 1_800_000_000 + 12 * 3600, sub: "mailto:owner@example.test",
    });
    const raw = Buffer.from(signature!, "base64url");
    expect(raw).toHaveLength(64);
    const publicKey = Buffer.from(keys.publicKey, "base64url");
    const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256",
      x: publicKey.subarray(1, 33).toString("base64url"), y: publicKey.subarray(33).toString("base64url") } });
    expect(verify("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" }, raw)).toBe(true);
    // Push services refuse an expiry more than 24 hours ahead.
    const capped = createVapidJwt(keys, "https://web.push.apple.com", { nowSeconds: 0, ttlSeconds: 7 * 24 * 3600 });
    expect(JSON.parse(Buffer.from(capped.split(".")[1]!, "base64url").toString()).exp).toBe(24 * 3600);
  });

  it("builds the vapid Authorization header with t and k for the endpoint origin", () => {
    const keys = fabricatedVapidKeys();
    const header = vapidAuthorizationHeader(keys, "https://fcm.googleapis.com/fcm/send/abc?x=1");
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(header);
    expect(match?.[2]).toBe(keys.publicKey);
    const claims = JSON.parse(Buffer.from(match![1]!.split(".")[1]!, "base64url").toString());
    expect(claims.aud).toBe("https://fcm.googleapis.com");
  });
});

describe("aes128gcm payload encryption (RFC 8291)", () => {
  it("reproduces the RFC 8291 appendix A message", () => {
    const body = encryptWebPushPayload(
      {
        p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      Buffer.from("When I grow up, I want to be a watermelon"),
      {
        salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"),
        senderPrivateKey: Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"),
      },
    );
    expect(body.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("round-trips: the subscriber decrypts with its private key and auth secret", () => {
    const subscriber = fabricatedSubscriber();
    const message = JSON.stringify({ title: "BlackBird", body: "TR-1 · Ship it?", badgeCount: 3 });
    const body = encryptWebPushPayload(subscriber.keys, Buffer.from(message));
    expect(body.readUInt32BE(16)).toBe(4096);
    expect(body.readUInt8(20)).toBe(65);
    expect(decryptWebPushBody(body, subscriber).toString()).toBe(message);
    // A fresh salt and ephemeral key every time.
    expect(encryptWebPushPayload(subscriber.keys, Buffer.from(message)).equals(body)).toBe(false);
    // Another subscriber cannot read it.
    expect(() => decryptWebPushBody(body, { ...fabricatedSubscriber(), keys: { ...subscriber.keys } })).toThrow();
  });

  it("posts the encrypted body with VAPID, TTL and Urgency headers and reports 404/410 as gone", async () => {
    const subscriber = fabricatedSubscriber();
    const vapid = fabricatedVapidKeys();
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 201 }));
    const result = await sendWebPush(subscriber, { title: "BlackBird" }, vapid, { fetchImpl: fetchImpl as typeof fetch, ttlSeconds: 600 });
    expect(result).toEqual({ status: 201, ok: true, gone: false });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(subscriber.endpoint);
    const headers = init!.headers as Record<string, string>;
    expect(headers["Content-Encoding"]).toBe("aes128gcm");
    expect(headers.TTL).toBe("600");
    expect(headers.Urgency).toBe("high");
    expect(headers.Authorization).toMatch(new RegExp(`^vapid t=[^,]+, k=${vapid.publicKey}$`));
    expect(JSON.parse(decryptWebPushBody(init!.body as Uint8Array, subscriber).toString())).toEqual({ title: "BlackBird" });
    for (const status of [404, 410]) {
      const gone = await sendWebPush(subscriber, {}, vapid, { fetchImpl: (async () => new Response(null, { status })) as typeof fetch });
      expect(gone).toEqual({ status, ok: false, gone: true });
    }
  });
});

describe("Web Push files of the instance", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "paperclip-web-push-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("reads no keys without the file, nor from a file that does not hold a matching pair", async () => {
    expect(await readVapidKeys(root)).toBeNull();
    const target = webPushVapidKeysPath(root);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "not json");
    expect(await readVapidKeys(root)).toBeNull();
    const a = fabricatedVapidKeys();
    const b = fabricatedVapidKeys();
    await writeFile(target, JSON.stringify({ ...a, privateKey: b.privateKey }));
    expect(await readVapidKeys(root)).toBeNull();
    await writeFile(target, JSON.stringify({ ...a, subject: "owner" }));
    expect(await readVapidKeys(root)).toBeNull();
    await writeVapidKeysFile(root, a);
    expect(await readVapidKeys(root)).toEqual(a);
  });

  it("stores subscriptions by endpoint in a 0600 file written through a rename, and removes only the owner's", async () => {
    const store = webPushSubscriptionStore({ instanceRoot: root, now: () => new Date("2026-12-04T10:00:00.000Z") });
    const one = fabricatedSubscriber();
    const two = fabricatedSubscriber();
    await Promise.all([
      store.upsert({ endpoint: one.endpoint, userId: "owner", companyId: "c1", keys: one.keys }),
      store.upsert({ endpoint: two.endpoint, userId: "other", companyId: "c1", keys: two.keys }),
    ]);
    const file = webPushSubscriptionsPath(root);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(path.dirname(file))).toEqual(["subscriptions.json"]);
    const stored = JSON.parse(await readFile(file, "utf8"));
    expect(stored.subscriptions[one.endpoint]).toEqual({ endpoint: one.endpoint, userId: "owner", companyId: "c1", keys: one.keys, createdAt: "2026-12-04T10:00:00.000Z" });
    expect((await store.list()).map((row) => row.userId).sort()).toEqual(["other", "owner"]);

    // Replacing the same endpoint keeps one entry.
    await store.upsert({ endpoint: one.endpoint, userId: "owner", companyId: "c2", keys: one.keys });
    expect((await store.list()).filter((row) => row.endpoint === one.endpoint).map((row) => row.companyId)).toEqual(["c2"]);

    expect(await store.remove(two.endpoint, { userId: "owner" })).toBe(false);
    expect(await store.remove(two.endpoint, { userId: "other" })).toBe(true);
    expect(await store.remove(one.endpoint)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(path.dirname(file))).toEqual(["subscriptions.json"]);
  });

  it("accepts only https endpoints of the browsers' push services", () => {
    expect(isAllowedPushEndpoint("https://web.push.apple.com/QH8x")).toBe(true);
    expect(isAllowedPushEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
    expect(isAllowedPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
    expect(isAllowedPushEndpoint("http://web.push.apple.com/x")).toBe(false);
    expect(isAllowedPushEndpoint("https://push.apple.com.attacker.test/x")).toBe(false);
    expect(isAllowedPushEndpoint("https://127.0.0.1/x")).toBe(false);
    expect(isAllowedPushEndpoint("https://web.push.apple.com:8443/x")).toBe(false);
    expect(isAllowedPushEndpoint("not a url")).toBe(false);
  });
});

describe("key creation command", () => {
  let home: string;
  beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), "paperclip-vapid-home-")); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });
  const env = (extra: Record<string, string> = {}) => {
    const base: Record<string, string> = { PATH: process.env.PATH ?? "", PAPERCLIP_HOME: home, ...extra };
    return base;
  };

  it("creates the pair once with mode 0600, prints only the public key and refuses to overwrite it", async () => {
    const { stdout } = await run(process.execPath, [SCRIPT, "--subject", "mailto:owner@example.test"], { env: env() });
    const root = path.join(home, "instances", "default");
    const file = webPushVapidKeysPath(root);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const keys = await readVapidKeys(root);
    expect(keys?.subject).toBe("mailto:owner@example.test");
    expect(stdout).toBe(`${keys!.publicKey}\n`);
    expect(stdout).not.toContain(keys!.privateKey);

    const before = await readFile(file, "utf8");
    await expect(run(process.execPath, [SCRIPT, "--subject", "mailto:owner@example.test"], { env: env() })).rejects.toMatchObject({ code: 1 });
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("takes the instance's https public URL as subject and refuses without one", async () => {
    await expect(run(process.execPath, [SCRIPT], { env: env() })).rejects.toMatchObject({ code: 1 });
    await expect(stat(webPushVapidKeysPath(path.join(home, "instances", "default")))).rejects.toThrow();
    await run(process.execPath, [SCRIPT], { env: env({ PAPERCLIP_INSTANCE_ID: "studio", PAPERCLIP_PUBLIC_URL: "https://board.example.test/app" }) });
    expect((await readVapidKeys(path.join(home, "instances", "studio")))?.subject).toBe("https://board.example.test");
  });

  it("is not run by the server: no keys appear without the command", async () => {
    vi.stubEnv("PAPERCLIP_HOME", home);
    try {
      expect(await readVapidKeys()).toBeNull();
      await expect(stat(path.join(home, "instances", "default", "secrets"))).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
