#!/usr/bin/env node
// STUDIO-0140: create the Web Push (VAPID) key pair of this instance, once.
//
//   node server/scripts/create-web-push-keys.mjs [--subject https://host | mailto:name@example.com] [--instance-dir DIR]
//
// Writes <instance>/secrets/web-push-vapid.json with mode 0600 and prints only
// the public key. Refuses to overwrite an existing file: replacing the pair
// would silently cut every saved device subscription. The server never creates
// this file itself; without it, push stays off.
//
// <instance> is $PAPERCLIP_HOME (default ~/.paperclip) /instances/ $PAPERCLIP_INSTANCE_ID
// (default "default"), the same rule as the server. The subject is the contact
// the push services see; by default the instance's public URL (PAPERCLIP_PUBLIC_URL,
// PAPERCLIP_AUTH_PUBLIC_BASE_URL or auth.publicBaseUrl of config.json), which must be https.
// No dependency: node:crypto and node:fs only.

import { generateKeyPairSync } from "node:crypto";
import { closeSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function argValue(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) fail(`${name} needs a value`);
  return value;
}

function instanceRoot() {
  const explicit = argValue("--instance-dir");
  if (explicit) return path.resolve(explicit);
  const rawHome = process.env.PAPERCLIP_HOME?.trim();
  const home = rawHome
    ? path.resolve(rawHome === "~" ? os.homedir() : rawHome.startsWith("~/") ? path.join(os.homedir(), rawHome.slice(2)) : rawHome)
    : path.resolve(os.homedir(), ".paperclip");
  const instanceId = process.env.PAPERCLIP_INSTANCE_ID?.trim() || "default";
  if (!/^[a-zA-Z0-9_-]+$/.test(instanceId)) fail(`Invalid PAPERCLIP_INSTANCE_ID '${instanceId}'.`);
  return path.resolve(home, "instances", instanceId);
}

function configuredPublicUrl(root) {
  const fromEnv = [process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL, process.env.PAPERCLIP_PUBLIC_URL]
    .find((value) => typeof value === "string" && value.trim());
  if (fromEnv) return fromEnv.trim();
  try {
    const config = JSON.parse(readFileSync(path.join(root, "config.json"), "utf8"));
    const value = config?.auth?.publicBaseUrl;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

function resolveSubject(root) {
  const explicit = argValue("--subject");
  if (explicit) {
    if (!/^(mailto:\S+@\S+|https:\/\/\S+)$/.test(explicit)) fail("--subject must be a mailto: address or an https:// URL");
    return explicit;
  }
  const publicUrl = configuredPublicUrl(root);
  if (publicUrl) {
    try {
      const url = new URL(publicUrl);
      if (url.protocol === "https:") return url.origin;
    } catch { /* falls through to the error below */ }
  }
  fail("No https public URL is configured for this instance; pass --subject https://<public host> or --subject mailto:<address>");
}

const root = instanceRoot();
const target = path.join(root, "secrets", "web-push-vapid.json");
if (existsSync(target)) fail(`${target} already exists; it was not overwritten.`);
const subject = resolveSubject(root);

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const jwk = privateKey.export({ format: "jwk" });
const publicKey = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
if (publicKey.length !== 65 || Buffer.from(jwk.d, "base64url").length !== 32) fail("Key generation returned an unexpected key size");

const content = `${JSON.stringify({
  version: 1,
  subject,
  publicKey: publicKey.toString("base64url"),
  privateKey: jwk.d,
  createdAt: new Date().toISOString(),
}, null, 2)}\n`;

mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
let fd;
try {
  // "wx": created here or not at all, even if another run raced this one.
  fd = openSync(target, "wx", 0o600);
} catch (error) {
  if (error && error.code === "EEXIST") fail(`${target} already exists; it was not overwritten.`);
  throw error;
}
try {
  fchmodSync(fd, 0o600);
  writeSync(fd, content);
} finally {
  closeSync(fd);
}
process.stdout.write(`${publicKey.toString("base64url")}\n`);
