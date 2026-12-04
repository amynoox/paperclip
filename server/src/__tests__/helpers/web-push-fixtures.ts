import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { VapidKeys } from "../../services/web-push.js";

/** STUDIO-0140 tests: fabricated keys only, never a real device or push service. */
export function fabricatedVapidKeys(subject = "https://push-owner.example.test"): VapidKeys {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string; y: string };
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return { publicKey: publicKey.toString("base64url"), privateKey: jwk.d, subject };
}

export async function writeVapidKeysFile(instanceRoot: string, keys: VapidKeys = fabricatedVapidKeys()) {
  const target = path.join(instanceRoot, "secrets", "web-push-vapid.json");
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify({ version: 1, ...keys, createdAt: new Date().toISOString() }), { mode: 0o600 });
  await chmod(target, 0o600);
  return keys;
}

/** A browser-side subscription: its private key stays in the test to decrypt what the server sends. */
export function fabricatedSubscriber(endpoint = `https://web.push.apple.com/${randomBytes(12).toString("base64url")}`) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    endpoint,
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    privateKey: ecdh.getPrivateKey(),
  };
}

/** RFC 8291 decryption as a user agent does it, for one-record aes128gcm bodies. */
export function decryptWebPushBody(body: Uint8Array, subscriber: { privateKey: Uint8Array; keys: { p256dh: string; auth: string } }): Buffer {
  const buffer = Buffer.from(body);
  const salt = buffer.subarray(0, 16);
  const recordSize = buffer.readUInt32BE(16);
  const idLength = buffer.readUInt8(20);
  const asPublic = buffer.subarray(21, 21 + idLength);
  const ciphertext = buffer.subarray(21 + idLength);
  if (recordSize < ciphertext.length) throw new Error("record larger than rs");
  const ua = createECDH("prime256v1");
  ua.setPrivateKey(Buffer.from(subscriber.privateKey));
  const uaPublic = Buffer.from(subscriber.keys.p256dh, "base64url");
  const ecdhSecret = ua.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, Buffer.from(subscriber.keys.auth, "base64url"), keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "latin1"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "latin1"), 12));
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const padded = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  if (padded[end] !== 0x02) throw new Error("missing last-record delimiter");
  return padded.subarray(0, end);
}
