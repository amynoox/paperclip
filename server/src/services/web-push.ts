import { createECDH, createPrivateKey, createCipheriv, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";

/**
 * STUDIO-0140: Web Push with node:crypto only.
 *  - VAPID (RFC 8292): an ES256 JWT for the push service origin, sent as
 *    `Authorization: vapid t=<jwt>, k=<public key>`.
 *  - Payload encryption (RFC 8291 + RFC 8188, aes128gcm): ECDH P-256 with the
 *    subscriber key, HKDF-SHA-256 with the subscriber auth secret, one record.
 * Nothing here logs; callers log only counts and status codes.
 */

export type VapidKeys = {
  /** Uncompressed P-256 public key (65 bytes), base64url. */
  publicKey: string;
  /** P-256 private scalar (32 bytes), base64url. */
  privateKey: string;
  /** Contact for the push services: a mailto: or https: URL. */
  subject: string;
};

export type PushSubscriptionKeys = { p256dh: string; auth: string };

export type WebPushTarget = { endpoint: string; keys: PushSubscriptionKeys };

export function base64UrlEncode(value: Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}

export function base64UrlDecode(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

function vapidPrivateKeyObject(keys: Pick<VapidKeys, "publicKey" | "privateKey">): KeyObject {
  const publicKey = base64UrlDecode(keys.publicKey);
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) throw new Error("VAPID public key must be an uncompressed P-256 point");
  const d = base64UrlDecode(keys.privateKey);
  if (d.length !== 32) throw new Error("VAPID private key must be 32 bytes");
  return createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: base64UrlEncode(d),
      x: base64UrlEncode(publicKey.subarray(1, 33)),
      y: base64UrlEncode(publicKey.subarray(33, 65)),
    },
  });
}

/** True when the pair is a usable P-256 key pair (the private key matches the public key). */
export function isValidVapidKeyPair(keys: Pick<VapidKeys, "publicKey" | "privateKey">): boolean {
  try {
    vapidPrivateKeyObject(keys);
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(base64UrlDecode(keys.privateKey));
    return ecdh.getPublicKey().equals(base64UrlDecode(keys.publicKey));
  } catch {
    return false;
  }
}

/** RFC 8292 JWT: header {typ, alg: ES256}, claims {aud: endpoint origin, exp, sub}. */
export function createVapidJwt(
  keys: VapidKeys,
  audience: string,
  options: { nowSeconds?: number; ttlSeconds?: number } = {},
): string {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  // Push services refuse an expiry more than 24 hours ahead.
  const ttl = Math.min(Math.max(options.ttlSeconds ?? 12 * 60 * 60, 60), 24 * 60 * 60);
  const header = base64UrlEncode(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = base64UrlEncode(Buffer.from(JSON.stringify({ aud: audience, exp: now + ttl, sub: keys.subject })));
  const signingInput = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(signingInput), {
    key: vapidPrivateKeyObject(keys),
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export function vapidAuthorizationHeader(keys: VapidKeys, endpoint: string, options: { nowSeconds?: number } = {}): string {
  const audience = new URL(endpoint).origin;
  return `vapid t=${createVapidJwt(keys, audience, options)}, k=${keys.publicKey}`;
}

const RECORD_SIZE = 4096;

function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, salt, info, length));
}

/**
 * RFC 8291 aes128gcm body for one subscriber: header (salt, rs, keyid = the
 * sender's ephemeral public key) followed by a single encrypted record. The
 * salt and the ephemeral private key are injectable for test vectors only.
 */
export function encryptWebPushPayload(
  keys: PushSubscriptionKeys,
  plaintext: Uint8Array,
  options: { salt?: Uint8Array; senderPrivateKey?: Uint8Array } = {},
): Buffer {
  const uaPublic = base64UrlDecode(keys.p256dh);
  const authSecret = base64UrlDecode(keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error("Subscription p256dh must be an uncompressed P-256 point");
  if (authSecret.length < 16) throw new Error("Subscription auth secret must be 16 bytes");
  const salt = Buffer.from(options.salt ?? randomBytes(16));
  if (salt.length !== 16) throw new Error("Salt must be 16 bytes");

  const sender = createECDH("prime256v1");
  if (options.senderPrivateKey) sender.setPrivateKey(Buffer.from(options.senderPrivateKey));
  else sender.generateKeys();
  const asPublic = sender.getPublicKey();
  const ecdhSecret = sender.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), uaPublic, asPublic]);
  const ikm = hkdf(ecdhSecret, authSecret, keyInfo, 32);
  const cek = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "latin1"), 16);
  const nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0", "latin1"), 12);

  // One record: the plaintext, then the 0x02 last-record delimiter.
  const padded = Buffer.concat([Buffer.from(plaintext), Buffer.from([0x02])]);
  if (padded.length + 16 > RECORD_SIZE) throw new Error("Push payload is too large for one record");
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ciphertext]);
}

export type WebPushUrgency = "very-low" | "low" | "normal" | "high";

export type WebPushSendResult = { status: number; ok: boolean; gone: boolean };

/** POST one encrypted message to a subscription endpoint. Never throws for an HTTP status. */
export async function sendWebPush(
  target: WebPushTarget,
  payload: unknown,
  vapid: VapidKeys,
  options: { ttlSeconds?: number; urgency?: WebPushUrgency; topic?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<WebPushSendResult> {
  const body = encryptWebPushPayload(target.keys, Buffer.from(JSON.stringify(payload), "utf8"));
  const headers: Record<string, string> = {
    Authorization: vapidAuthorizationHeader(vapid, target.endpoint),
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(Math.max(0, Math.trunc(options.ttlSeconds ?? 24 * 60 * 60))),
    Urgency: options.urgency ?? "high",
  };
  if (options.topic) headers.Topic = options.topic;
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(target.endpoint, {
    method: "POST",
    headers,
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });
  // Drain the body so the connection is released; its content is never logged.
  await response.arrayBuffer().catch(() => undefined);
  return { status: response.status, ok: response.ok, gone: response.status === 404 || response.status === 410 };
}
