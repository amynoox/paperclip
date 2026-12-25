import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "./system-recovery-state.js";

/**
 * STUDIO-0144: what a Claude account said about itself in the runs made on it.
 * The claude-local adapter keeps the CLI's `rate_limit_event` of each run as
 * `claudeRateLimit` in the run's result; it tells included subscription usage
 * from usage that consumes paid credits, and gives the time the included usage
 * comes back. It works with the setup-token keys the usage route refuses.
 *
 * STUDIO-0201: the state is judged for one account and one model family. A
 * limit of one model (Fable) says nothing of the others, and a run of another
 * model on included usage does not lift it; the 5-hour and weekly limits of the
 * account hold for every model. The latest run of the same family decides. When
 * it has no recognised event (older adapter, the event missing or changed
 * shape, a run stopped before the provider answered) there is no state, and the
 * chain behaves as it did before STUDIO-0144. A run whose model was not kept
 * counts for every family, as every run did before.
 */

export type RunUsageState = "included" | "paid_credits" | "no_credits";

export type ClaudeRunRateLimit = {
  status: "allowed" | "allowed_warning" | "rejected";
  isUsingOverage: boolean | null;
  overageSeen: boolean;
  overageStatus: string | null;
  rateLimitType: string | null;
  resetsAt: string | null;
};

export type ConnectionRunUsage = {
  connectionId: string;
  state: RunUsageState;
  /** When included usage is expected back; null for included usage. */
  until: Date | null;
  /** True when the reset time came from the run, false when the default wait was used. */
  untilReported: boolean;
  runId: string;
  agentId: string;
  observedAt: Date;
  /** True when that run is known to be of the model family that was asked for. */
  sameModel: boolean;
  rateLimit: ClaudeRunRateLimit;
};

/** The states of the connections, asked for the model a role would run there. */
export type ConnectionRunUsageLookup = { of(connectionId: string, model: string): ConnectionRunUsage | null };

type ConnectionRun = {
  id: string; agentId: string; connectionId: string | null; observedAt: Date; rateLimit: unknown;
  /** The model the run kept, or null when it kept none or several. */
  model: string | null;
};

/** Finished runs are looked at over the same window as the chain's other evidence. */
const RUN_USAGE_WINDOW_MS = 8 * 24 * 60 * 60_000;
const RUN_USAGE_ROWS = 400;
const FINISHED = ["succeeded", "failed", "timed_out"];
const STATUSES = new Set(["allowed", "allowed_warning", "rejected"]);

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

/** The `claudeRateLimit` a run kept, or null when it has none or its shape is not the known one. */
export function readClaudeRunRateLimit(value: unknown): ClaudeRunRateLimit | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.status !== "string" || !STATUSES.has(raw.status)) return null;
  if (raw.isUsingOverage !== null && raw.isUsingOverage !== undefined && typeof raw.isUsingOverage !== "boolean") return null;
  if (raw.overageSeen !== undefined && typeof raw.overageSeen !== "boolean") return null;
  const isUsingOverage = typeof raw.isUsingOverage === "boolean" ? raw.isUsingOverage : null;
  return {
    status: raw.status as ClaudeRunRateLimit["status"],
    isUsingOverage,
    overageSeen: raw.overageSeen === true || isUsingOverage === true,
    overageStatus: typeof raw.overageStatus === "string" ? raw.overageStatus : null,
    rateLimitType: typeof raw.rateLimitType === "string" ? raw.rateLimitType : null,
    resetsAt: isoOrNull(raw.resetsAt),
  };
}

/**
 * One run's word on its account, the owner's rule of 4 Dec 2026 kept exactly:
 * - paid credits in use at the end of the run: "paid_credits", until the
 *   included usage comes back;
 * - the run refused at its limit: "no_credits" (limit reached), until the reset;
 * - otherwise, with paid credits reported as not in use: "included";
 * - anything else: no state (null).
 * A state whose reset has passed is no state any more.
 */
export function runUsageState(rateLimit: ClaudeRunRateLimit, observedAt: Date, now: Date):
  { state: RunUsageState; until: Date | null; untilReported: boolean } | null {
  const reported = rateLimit.resetsAt ? new Date(rateLimit.resetsAt) : null;
  const blocked = (state: RunUsageState) => {
    const until = reported ?? new Date(observedAt.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS);
    return until.getTime() > now.getTime() ? { state, until, untilReported: reported !== null } : null;
  };
  if (rateLimit.isUsingOverage === true) return blocked("paid_credits");
  if (rateLimit.status === "rejected") return blocked("no_credits");
  if (rateLimit.isUsingOverage === false) return { state: "included", until: null, untilReported: false };
  return null;
}

/** The family of a Claude model: "claude-fable-5-2" and "fable" are both "fable"; null when none is named. */
export function claudeModelFamily(model: string | null | undefined): string | null {
  return (model ?? "").toLowerCase().split(/[^a-z]+/)
    .find(word => word.length > 2 && !NOT_A_FAMILY.has(word)) ?? null;
}
// Words of a model's name that name no family, and what a run keeps when it does not know its model or used several.
const NOT_A_FAMILY = new Set(["claude", "anthropic", "global", "apac", "mixed", "unknown", "default", "latest"]);

/**
 * Whether a run's limit is its model's only. The provider names the account's
 * windows `five_hour` and `seven_day`; `seven_day_opus` and the like are one
 * model's, and `seven_day_overage_included` was only seen on runs of the model
 * that has an allowance of its own. `overage` closes paid usage, which leaves
 * the included usage of the other models. A limit without a name is the account's.
 */
function isModelLimit(rateLimit: ClaudeRunRateLimit) {
  const type = rateLimit.rateLimitType ?? "";
  return type.startsWith("seven_day_") || type === "overage";
}

/** One account's state for one model family, from its finished runs, the latest first. */
export function runUsageForModel(runs: ConnectionRun[], model: string, now: Date): ConnectionRunUsage | null {
  const family = claudeModelFamily(model);
  // The latest run of another model on included usage: the account's own windows were open then.
  let open: ConnectionRunUsage | null = null;
  for (const run of runs) {
    const runFamily = claudeModelFamily(run.model);
    const otherModel = family !== null && runFamily !== null && runFamily !== family;
    const rateLimit = readClaudeRunRateLimit(run.rateLimit);
    const judged = rateLimit ? runUsageState(rateLimit, run.observedAt, now) : null;
    if (!rateLimit || !judged) {
      if (otherModel) continue;
      return open;
    }
    const usage: ConnectionRunUsage = {
      connectionId: run.connectionId!, ...judged, runId: run.id, agentId: run.agentId, observedAt: run.observedAt,
      sameModel: family !== null && runFamily === family, rateLimit,
    };
    if (judged.state === "included") {
      if (!otherModel) return usage;
      open ??= usage;
      continue;
    }
    // A limit of the account, before a run that found the account open: over.
    if (!isModelLimit(rateLimit)) {
      if (open) continue;
      return usage;
    }
    if (!otherModel) return usage;
  }
  return open;
}

/** What each of these Claude connections reported in the finished runs of the company. */
export async function connectionRunUsage(db: Db, input: { companyId: string; connectionIds: string[]; now: Date }):
  Promise<ConnectionRunUsageLookup> {
  const ids = [...new Set(input.connectionIds)];
  if (ids.length === 0) return { of: () => null };
  const connectionId = sql<string>`${heartbeatRuns.contextSnapshot} #>> '{aiConnection,connectionId}'`;
  const observedAt = sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`;
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      connectionId,
      observedAt: observedAt.mapWith(heartbeatRuns.updatedAt),
      rateLimit: sql<unknown>`${heartbeatRuns.resultJson} -> 'claudeRateLimit'`,
      // The model kept with the limit, else the one the run's usage was recorded for ("mixed" when several).
      model: sql<string | null>`coalesce(${heartbeatRuns.resultJson} #>> '{claudeRateLimit,model}', ${heartbeatRuns.usageJson} ->> 'model')`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      gte(heartbeatRuns.startedAt, new Date(input.now.getTime() - RUN_USAGE_WINDOW_MS)),
      inArray(heartbeatRuns.status, FINISHED),
      eq(sql`${heartbeatRuns.contextSnapshot} #>> '{aiConnection,provider}'`, "anthropic"),
      inArray(connectionId, ids),
    ))
    .orderBy(desc(observedAt))
    .limit(RUN_USAGE_ROWS);
  return { of: (id, model) => runUsageForModel(rows.filter(row => row.connectionId === id), model, input.now) };
}
