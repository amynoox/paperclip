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
 */

export const AI_FALLBACK_USAGE_TTL_MS = 2 * 60_000;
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
  // Only the company-shared subscriptions a chain step can bind to: Claude, and (STUDIO-0145) OpenAI for Codex.
  if (!metadata.success || (metadata.data.provider !== "anthropic" && metadata.data.provider !== "openai")
    || metadata.data.method !== "subscription" || row.grant.kind !== "organization") return unavailable;
  if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active"
    || row.connection.healthStatus !== "ok" || aiSubscriptionNeedsIsolatedLogin(row.connection.config)) return unavailable;
  const value = await aiConnectionService(db).credential(row);
  const result = await probeAiConnectionUsage(metadata.data, value);
  // A Codex subscription reports its credits, not a switch: credits left means a full account continues on them.
  if (metadata.data.provider === "openai" && result.overage) {
    return { ...result, overage: { ...result.overage, enabled: result.overage.enabled ?? result.overage.available } };
  }
  return result;
}

type Entry = { at: number; value: AccountUsageRead | null; promise: Promise<AccountUsageRead> };
const cache = new Map<string, Entry>();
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

/** The account's usage, from the cache while it is fresh, else one read shared by every caller. */
export function readAccountUsage(db: Db, account: AiFallbackAccount): Promise<AccountUsageRead> {
  const key = keyOf(account);
  const entry = cache.get(key);
  if (entry && (entry.value === null || Date.now() - entry.at < AI_FALLBACK_USAGE_TTL_MS)) return entry.promise;
  const fresh: Entry = { at: Date.now(), value: null, promise: Promise.resolve(null as never) };
  fresh.promise = probe(db, account)
    .catch((): ProbeResult => ({ status: "unavailable", errorCode: "credential_unreadable", checkedAt: new Date().toISOString(), limits: [] }))
    .then((result) => {
      const read: AccountUsageRead = {
        connectionId: account.connectionId, grantId: account.grantId, status: result.status,
        errorCode: result.errorCode ?? null, checkedAt: result.checkedAt, limits: result.limits ?? [],
        // Only the two flags: never an amount, a balance or anything that names the account.
        overage: result.overage ? { enabled: result.overage.enabled ?? null, available: result.overage.available ?? null } : null,
      };
      fresh.value = read;
      fresh.at = Date.now();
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
  if (!entry?.value || (options.fresh && Date.now() - entry.at >= AI_FALLBACK_USAGE_TTL_MS)) return null;
  return entry.value;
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
