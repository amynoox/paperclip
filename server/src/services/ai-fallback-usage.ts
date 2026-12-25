import { and, eq } from "drizzle-orm";
import { connectionGrants, toolConnections, type Db } from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  aiSubscriptionNeedsIsolatedLogin,
  type AiConnectionUsage,
  type AiConnectionUsageLimit,
  type AiConnectionUsageOverage,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { probeAiConnectionUsage } from "./ai-connection-usage.js";
import { aiConnectionService } from "./ai-connections.js";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "./system-recovery-state.js";

/**
 * STUDIO-0142: the usage a Claude subscription account reports (and, since
 * STUDIO-0145, a company-shared OpenAI subscription used by Codex), read once per
 * account and shared by every agent whose AI fallback chain names it. A read
 * sends no prompt and spends no model tokens. It is kept for a short while, so
 * planning a run and showing the chain never read more than once per account
 * in that time. A read that fails changes nothing: the chain keeps the
 * evidence of the agent's own stopped runs.
 *
 * STUDIO-0204: while work is held for a limit, the accounts that hold it are
 * read again on a schedule (`accountReadDueAt`), once each for every role. A
 * personal account is read like a shared one: a role's own sign-in means one.
 */

export const AI_FALLBACK_USAGE_TTL_MS = 2 * 60_000;
/** STUDIO-0204: how often an account that holds work is read again; twice as long after each refused read, up to two hours. */
export const HELD_ACCOUNT_READ_EVERY_MS = 15 * 60_000;
const HELD_ACCOUNT_READ_MAX_MS = 2 * 60 * 60_000;
/** An account is read again just after the return its full window announced. */
const AFTER_RESET_MS = 5_000;
/** Planning a run never waits longer than this for a read; the read still fills the cache. */
const PLAN_WAIT_MS = 5_000;
/**
 * The windows every model of the account counts against: Claude's 5-hour and
 * weekly windows, and (STUDIO-0145) the primary and secondary windows of a
 * Codex subscription (5 hours and a week on ChatGPT plans).
 */
const COMMON_WINDOWS = new Set(["five_hour", "seven_day", "codex.primary_window", "codex.secondary_window"]);

export type AiFallbackAccount = { companyId: string; connectionId: string; grantId: string };
export type AccountUsageRead = {
  connectionId: string;
  grantId: string;
  status: AiConnectionUsage["status"];
  errorCode: string | null;
  checkedAt: string;
  limits: AiConnectionUsageLimit[];
  /** What the account does past its included usage: continue on paid credits, or stop. Null when the read does not say. */
  overage: { enabled: boolean | null; available: boolean | null } | null;
};
type ProbeResult = Pick<AiConnectionUsage, "status" | "checkedAt" | "limits"> & {
  errorCode?: string | null;
  overage?: Pick<AiConnectionUsageOverage, "enabled" | "available"> | null;
};
type Probe = (db: Db, account: AiFallbackAccount) => Promise<ProbeResult>;

async function probeAccount(db: Db, account: AiFallbackAccount): Promise<ProbeResult> {
  const unavailable = { status: "unavailable" as const, errorCode: "connection_unavailable", checkedAt: new Date().toISOString(), limits: [] };
  const [row] = await db.select({ connection: toolConnections, grant: connectionGrants }).from(toolConnections)
    .innerJoin(connectionGrants, and(eq(connectionGrants.companyId, toolConnections.companyId), eq(connectionGrants.connectionId, toolConnections.id)))
    .where(and(eq(toolConnections.companyId, account.companyId), eq(toolConnections.id, account.connectionId),
      eq(connectionGrants.id, account.grantId), eq(toolConnections.connectionPurpose, "ai")))
    .limit(1);
  if (!row) return unavailable;
  const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
  // Only the subscriptions a chain step can run on: Claude, and (STUDIO-0145) OpenAI for Codex.
  if (!metadata.success || !isChainAccount(metadata.data)) return unavailable;
  if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active"
    || row.connection.healthStatus !== "ok" || aiSubscriptionNeedsIsolatedLogin(row.connection.config)) return unavailable;
  const value = await aiConnectionService(db).credential(row);
  return asChainRead(metadata.data.provider, await probeAiConnectionUsage(metadata.data, value));
}

function isChainAccount(account: { provider: string; method: string }) {
  return (account.provider === "anthropic" || account.provider === "openai") && account.method === "subscription";
}

/** A Codex subscription reports its credits, not a switch: credits left means a full account continues on them. */
function asChainRead(provider: string, result: ProbeResult): ProbeResult {
  if (provider !== "openai" || !result.overage) return result;
  return { ...result, overage: { ...result.overage, enabled: result.overage.enabled ?? result.overage.available } };
}

type Entry = {
  at: number; value: AccountUsageRead | null; promise: Promise<AccountUsageRead>;
  /** Reads in a row the provider refused or that failed. */
  failures: number;
  /** The last read that succeeded, kept while a newer one is under way or was refused. */
  lastOk: { at: number; value: AccountUsageRead } | null;
};
const cache = new Map<string, Entry>();

/** A window read full whose announced return came since: that read says nothing of it any more. */
function returnedSince(limit: AiConnectionUsageLimit, readAt: number, now: number): boolean {
  const at = limit.usedPercent != null && limit.usedPercent >= 100 && limit.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN;
  return at > readAt && at <= now;
}

/** Whether the cached read can still answer: recent, and no full window came back since. */
function isFresh(entry: Entry): boolean {
  const now = Date.now();
  return now - entry.at < AI_FALLBACK_USAGE_TTL_MS && !entry.value?.limits.some(limit => returnedSince(limit, entry.at, now));
}
let probe: Probe = probeAccount;

/** Tests replace the provider read; no test reads a real account. */
export function setAiFallbackUsageProbeForTests(next?: Probe) {
  probe = next ?? probeAccount;
  cache.clear();
}

const keyOf = (account: AiFallbackAccount) => `${account.companyId}:${account.connectionId}:${account.grantId}`;

function hasCommonWindow(limits: AiConnectionUsageLimit[]) {
  return limits.some(limit => COMMON_WINDOWS.has(limit.id) && limit.usedPercent != null);
}

/** The connection's name for a trace line; null when it cannot be read. */
async function connectionNameOf(db: Db, account: AiFallbackAccount): Promise<string | null> {
  try {
    const [row] = await db.select({ name: toolConnections.name }).from(toolConnections)
      .where(and(eq(toolConnections.companyId, account.companyId), eq(toolConnections.id, account.connectionId))).limit(1);
    return row?.name ?? null;
  } catch {
    return null;
  }
}

/** Only the two flags: never an amount, a balance or anything that names the account. */
function accountRead(account: AiFallbackAccount, result: ProbeResult): AccountUsageRead {
  return {
    connectionId: account.connectionId, grantId: account.grantId, status: result.status,
    errorCode: result.errorCode ?? null, checkedAt: result.checkedAt, limits: result.limits ?? [],
    overage: result.overage ? { enabled: result.overage.enabled ?? null, available: result.overage.available ?? null } : null,
  };
}

/** The account's usage, from the cache while it is fresh, else one read shared by every caller. */
export function readAccountUsage(db: Db, account: AiFallbackAccount): Promise<AccountUsageRead> {
  const key = keyOf(account);
  const entry = cache.get(key);
  if (entry && (entry.value === null || isFresh(entry))) return entry.promise;
  const fresh: Entry = { at: Date.now(), value: null, promise: Promise.resolve(null as never), failures: entry?.failures ?? 0,
    lastOk: entry?.lastOk ?? null };
  fresh.promise = probe(db, account)
    .catch((): ProbeResult => ({ status: "unavailable", errorCode: "credential_unreadable", checkedAt: new Date().toISOString(), limits: [] }))
    .then((result) => {
      const read = accountRead(account, result);
      fresh.value = read;
      fresh.at = Date.now();
      fresh.failures = read.status === "ok" ? 0 : fresh.failures + 1;
      if (read.status === "ok") fresh.lastOk = { at: fresh.at, value: read };
      // The account's name as the studio gave it, and codes only: never an id, the credential or the provider's raw answer.
      // The name is looked up beside the read, never in its way: the read's answer does not wait for the trace.
      if (read.status !== "ok") {
        const fields = { status: read.status, errorCode: read.errorCode };
        void connectionNameOf(db, account).then(connectionName => logger.warn({ connectionName, ...fields },
          "AI fallback usage read failed; the chain keeps the evidence of failed runs"));
      } else if (!hasCommonWindow(read.limits)) {
        const fields = { windows: read.limits.map(limit => limit.id) };
        void connectionNameOf(db, account).then(connectionName => logger.warn({ connectionName, ...fields },
          "AI fallback usage read gave no 5-hour or weekly window; the chain keeps the evidence of failed runs"));
      }
      return read;
    });
  cache.set(key, fresh);
  return fresh.promise;
}

/** For planning a run: the read, or null when it does not come in time. Never throws. */
export async function readAccountUsageForPlan(db: Db, account: AiFallbackAccount): Promise<AccountUsageRead | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), PLAN_WAIT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([readAccountUsage(db, account), late]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** What the cache holds for the account, without reading anything; `fresh` refuses an expired read. */
export function cachedAccountUsage(account: AiFallbackAccount, options: { fresh?: boolean } = {}): AccountUsageRead | null {
  const entry = cache.get(keyOf(account));
  if (!entry?.value || (options.fresh && !isFresh(entry))) return null;
  return entry.value;
}

/**
 * STUDIO-0204: the newest read of the account, whatever its age, for work that
 * is held. Null when it failed, is still under way, or showed a full window
 * whose announced return has passed since.
 */
export function lastKnownAccountUsage(account: AiFallbackAccount, now: Date): AccountUsageRead | null {
  const entry = cache.get(keyOf(account));
  if (entry?.value?.status !== "ok") return null;
  return entry.value.limits.some(limit => returnedSince(limit, entry.at, now.getTime())) ? null : entry.value;
}

/**
 * STUDIO-0204: the last read that succeeded, only while it still shows a full
 * window whose return is to come: a newer read that was refused does not make
 * a full account look free. An older read that showed the account free says
 * nothing: it may have filled up since.
 */
export function lastFullAccountUsage(account: AiFallbackAccount, now: Date): AccountUsageRead | null {
  const last = cache.get(keyOf(account))?.lastOk;
  if (!last) return null;
  const read = { ...last.value, limits: last.value.limits.filter(limit => !returnedSince(limit, last.at, now.getTime())) };
  return fullWindowReturns(read).some(at => at > now.getTime()) ? read : null;
}

function fullWindowReturns(read: AccountUsageRead): number[] {
  return read.limits.flatMap((limit) => {
    const at = limit.usedPercent != null && limit.usedPercent >= 100 && limit.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN;
    return Number.isFinite(at) ? [at] : [];
  });
}

/**
 * STUDIO-0204: when an account that holds work is to be read again. At once if
 * it never was; every 15 minutes, and just after a full window's announced
 * return; after refused reads, twice as long each time, up to two hours.
 */
export function accountReadDueAt(account: AiFallbackAccount): number {
  const entry = cache.get(keyOf(account));
  if (!entry) return 0;
  // Being read now: a read that never ends does not stop the schedule.
  if (!entry.value) return entry.at + AI_FALLBACK_USAGE_TTL_MS;
  if (entry.value.status !== "ok") return entry.at + Math.min(HELD_ACCOUNT_READ_EVERY_MS * 2 ** entry.failures, HELD_ACCOUNT_READ_MAX_MS);
  const returns = fullWindowReturns(entry.value).filter(at => at > entry.at).map(at => at + AFTER_RESET_MS);
  return Math.min(entry.at + HELD_ACCOUNT_READ_EVERY_MS, ...returns);
}

/** STUDIO-0204: a read made for the accounts screen serves the chain too. A read that failed there changes nothing here. */
export function rememberAccountUsage(companyId: string, usage: Pick<AiConnectionUsage, "connectionId" | "grantId" | "provider" | "method"> & ProbeResult): boolean {
  if (usage.status !== "ok" || !isChainAccount(usage)) return false;
  const account = { companyId, connectionId: usage.connectionId, grantId: usage.grantId };
  const value = accountRead(account, asChainRead(usage.provider, usage));
  const at = Date.now();
  cache.set(keyOf(account), { at, value, promise: Promise.resolve(value), failures: 0, lastOk: { at, value } });
  return true;
}

/** STUDIO-0204: a connection was signed in again, turned on or off: what was read before no longer describes it. */
export function forgetAccountUsage(companyId: string, connectionId: string) {
  const prefix = `${companyId}:${connectionId}:`;
  for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
}

/** The model a window is scoped to, or null for a window that is not a model's. */
function windowModel(limit: AiConnectionUsageLimit): string | null {
  const scope = limit.scope ?? "";
  if (scope.includes("group:")) return null; // A named group is an allowance of its own.
  const scoped = /(?:^|·)\s*model:([^·]+)/.exec(scope);
  if (scoped) return scoped[1]!.trim().toLowerCase();
  const legacy = /^seven_day_([a-z][a-z0-9]*)$/.exec(limit.id);
  return legacy ? legacy[1]! : null;
}

function sameModel(windowName: string, roleModel: string) {
  if (!roleModel) return false;
  if (roleModel.includes(windowName) || windowName.includes(roleModel)) return true;
  const family = windowName.split(/[^a-z]+/).find(word => word.length > 2 && word !== "claude");
  return Boolean(family && roleModel.includes(family));
}

export type AccountUsageJudgement =
  | { state: "full"; until: Date; windows: AiConnectionUsageLimit[] }
  | { state: "free"; coversModel: boolean; windows: AiConnectionUsageLimit[] };

/**
 * The windows that matter for a role on this account: the 5-hour and weekly
 * windows, plus the window of the role's model when the read gives one. Null
 * when the read failed or gave no common window: the read then decides nothing.
 */
export function judgeAccountUsage(read: AccountUsageRead | null, roleModel: string, now: Date): AccountUsageJudgement | null {
  if (!read || read.status !== "ok" || !hasCommonWindow(read.limits)) return null;
  const model = roleModel.trim().toLowerCase();
  const common = read.limits.filter(limit => COMMON_WINDOWS.has(limit.id) && limit.usedPercent != null);
  const ofModel = read.limits.filter((limit) => {
    if (COMMON_WINDOWS.has(limit.id) || limit.usedPercent == null) return false;
    const name = windowModel(limit);
    return name !== null && sameModel(name, model);
  });
  const windows = [...common, ...ofModel];
  const full = windows.filter(limit => limit.usedPercent! >= 100);
  if (!full.length) return { state: "free", coversModel: ofModel.length > 0, windows };
  const fallback = now.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS;
  const resets = full.map((limit) => {
    const at = limit.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN;
    return Number.isFinite(at) && at > now.getTime() ? at : fallback;
  });
  return { state: "full", until: new Date(Math.max(...resets)), windows };
}

/**
 * The owner's rule of 4 Dec 2026: included usage and usage that consumes paid
 * credits are never mixed. For one account and one role's model:
 * - "included": the read shows the role's windows under their limits;
 * - "paid_credits": a window is full and the account continues on paid credits;
 * - "no_credits": a window is full and the account stops there (no paid credits);
 * - "unknown": the read failed, gave no 5-hour or weekly window, or does not say
 *   whether a full account continues on paid credits.
 */
export type AiFallbackUsageState = "included" | "paid_credits" | "no_credits" | "unknown";

export function accountUsageState(read: AccountUsageRead | null, roleModel: string, now: Date): {
  state: AiFallbackUsageState; until: Date | null;
} {
  const judged = judgeAccountUsage(read, roleModel, now);
  if (!judged) return { state: "unknown", until: null };
  if (judged.state === "free") return { state: "included", until: null };
  const overage = read!.overage;
  if (overage?.enabled === true && overage.available !== false) return { state: "paid_credits", until: judged.until };
  if (overage && (overage.enabled === false || overage.available === false)) return { state: "no_credits", until: judged.until };
  return { state: "unknown", until: judged.until };
}
