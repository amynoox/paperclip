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
 * The state of a connection is the one its latest finished run reports. A
 * latest run without a recognised event (older adapter, the event missing or
 * changed shape, a run stopped before the provider answered) gives no state:
 * the chain then behaves as it did before this change.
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
  rateLimit: ClaudeRunRateLimit;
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

/** The latest state each of these Claude connections reported in a finished run of the company. */
export async function connectionRunUsage(db: Db, input: { companyId: string; connectionIds: string[]; now: Date }):
  Promise<Map<string, ConnectionRunUsage>> {
  const result = new Map<string, ConnectionRunUsage>();
  const ids = [...new Set(input.connectionIds)];
  if (ids.length === 0) return result;
  const connectionId = sql<string>`${heartbeatRuns.contextSnapshot} #>> '{aiConnection,connectionId}'`;
  const observedAt = sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`;
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      connectionId,
      observedAt: observedAt.mapWith(heartbeatRuns.updatedAt),
      rateLimit: sql<unknown>`${heartbeatRuns.resultJson} -> 'claudeRateLimit'`,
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
  const decided = new Set<string>();
  for (const row of rows) {
    if (!row.connectionId || decided.has(row.connectionId)) continue;
    decided.add(row.connectionId); // The latest finished run decides, with or without the event.
    const rateLimit = readClaudeRunRateLimit(row.rateLimit);
    if (!rateLimit) continue;
    const judged = runUsageState(rateLimit, row.observedAt, input.now);
    if (!judged) continue;
    result.set(row.connectionId, {
      connectionId: row.connectionId, ...judged, runId: row.id, agentId: row.agentId, observedAt: row.observedAt, rateLimit,
    });
  }
  return result;
}
