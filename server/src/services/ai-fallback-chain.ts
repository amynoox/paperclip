import { z } from "zod";
import { and, desc, eq, gte, inArray, ne, or, sql } from "drizzle-orm";
import { activityLog, agentConfigRevisions, agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { readProviderFailure } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "./system-recovery-state.js";
import { parseProviderQuotaClockReset } from "./provider-quota-reset.js";
import { logActivity } from "./activity-log.js";
import { agentService } from "./agents.js";
import { cachedAccountUsage, judgeAccountUsage, readAccountUsageForPlan, type AccountUsageRead } from "./ai-fallback-usage.js";

/**
 * STUDIO-0138: an ordered chain of AI accounts for one agent. When a run stops
 * on a real usage limit, the agent moves to the next step whose account is not
 * known to be out of allowance, and comes back up the chain once the provider's
 * reported reset has passed. Every move happens before a run starts, never
 * during one. The evidence is the agent's own stopped runs and, for Claude
 * subscription steps, the usage each account reports (STUDIO-0142): a step the
 * read shows under its limits is free again at once, a step it shows full is
 * passed over without a failed run. The last step is never judged full by the
 * read: it is the last resort, paid credits included.
 */

type Agent = typeof agents.$inferSelect;

export const AI_FALLBACK_REVISION_SOURCE = "ai_fallback";
/** Weekly limits reset within seven days; older evidence is ignored. */
const EVIDENCE_WINDOW_MS = 8 * 24 * 60 * 60_000;
const EVIDENCE_ROWS = 200;
const LIMIT_ERROR_CODES = ["provider_quota", "native_provider_usage_limit"];
const LIMIT_CATEGORIES = ["quota_exhausted", "rate_limit"];

const label = z.string().trim().min(1).max(80).optional();
export const aiFallbackStepSchema = z.discriminatedUnion("engine", [
  z.object({
    engine: z.literal("claude"),
    connectionId: z.string().uuid(),
    grantId: z.string().uuid(),
    /** Optional model for this step, e.g. a lighter model on the same account. */
    model: z.string().trim().min(1).max(128).optional(),
    label,
  }).strict(),
  z.object({
    engine: z.literal("codex"),
    /** Defaults to the model and effort the agent last had on Codex. */
    model: z.string().trim().min(1).max(128).optional(),
    effort: z.string().trim().min(1).max(32).optional(),
    label,
  }).strict(),
]);
export type AiFallbackStep = z.infer<typeof aiFallbackStepSchema>;

export const aiFallbackChainSchema = z.object({
  enabled: z.boolean(),
  steps: z.array(aiFallbackStepSchema).max(8),
  /** Written by the server when it leaves an engine, so it can return to it exactly. */
  saved: z.object({
    claude: z.record(z.string(), z.unknown()).optional(),
    codex: z.record(z.string(), z.unknown()).optional(),
  }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  let codex = 0;
  value.steps.forEach((step, index) => {
    const key = stepKey(step);
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["steps", index], message: "Duplicate step" });
    seen.add(key);
    if (step.engine === "codex") codex += 1;
  });
  if (codex > 1) ctx.addIssue({ code: "custom", path: ["steps"], message: "At most one Codex step" });
  if (value.enabled && value.steps.length < 2) ctx.addIssue({ code: "custom", path: ["steps"], message: "A chain in use needs at least two steps" });
});
export type AiFallbackChain = z.infer<typeof aiFallbackChainSchema>;

function stepKey(step: AiFallbackStep) {
  return step.engine === "codex" ? "codex" : `claude:${step.connectionId}:${step.model ?? ""}`;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The agent's chain, or null when it has none, it is off, or the agent is not a managed Claude/Codex agent. */
export function readAiFallbackChain(agent: Pick<Agent, "adapterType" | "runtimeConfig">): AiFallbackChain | null {
  if (agent.adapterType !== "claude_local" && agent.adapterType !== "codex_local") return null;
  const raw = record(agent.runtimeConfig).aiFallback;
  if (raw === undefined) return null;
  const parsed = aiFallbackChainSchema.safeParse(raw);
  return parsed.success && parsed.data.enabled ? parsed.data : null;
}

export type UsageLimitScope = { scope: "account" } | { scope: "model"; model: string };

const NOT_A_LIMIT = /at\s+capacity|try\s+a\s+different\s+model|overloaded|temporarily\s+unavailable|high\s+demand/i;
const MODEL_LIMIT = /you(?:'|’)ve\s+hit\s+your\s+([a-z][\w.-]*)\s+limit/i;
const GENERIC_LIMIT_WORDS = new Set(["weekly", "usage", "session", "daily", "monthly", "5-hour", "hourly", "rate", "spending"]);
const ACCOUNT_LIMIT =
  /you(?:'|’)ve\s+hit\s+your\s+(?:(?:weekly|usage|session|daily|monthly|5[-\s]?hour)\s+)?limit|usage\s+limit\s+reached|claude\s+usage\s+limit|weekly\s+limit\s+reached|5[-\s]?hour\s+limit\s+reached|out\s+of\s+extra\s+usage|purchase\s+more\s+credits/i;

/**
 * A real usage limit, as opposed to a passing saturation. A limit on one model
 * family ("You've hit your Fable limit") is told apart from the account's.
 */
export function classifyUsageLimit(text: string | null | undefined): UsageLimitScope | null {
  if (!text || NOT_A_LIMIT.test(text)) return null;
  const model = MODEL_LIMIT.exec(text)?.[1]?.toLowerCase();
  if (model && !GENERIC_LIMIT_WORDS.has(model)) return { scope: "model", model };
  return ACCOUNT_LIMIT.test(text) ? { scope: "account" } : null;
}

export type ConnectionLimit = {
  provider: string;
  connectionId: string | null;
  scope: UsageLimitScope;
  resetAt: Date;
  resetReported: boolean;
  sourceRunId: string;
  /** When the run stopped: a usage read taken before it does not clear it. */
  observedAt: Date;
};

/**
 * Usage limits still in force, per account, from the agent's own runs. A later
 * successful run on the same account clears an older account-wide limit there.
 */
export async function activeConnectionLimits(db: Db, input: { companyId: string; agentId: string; now: Date }): Promise<ConnectionLimit[]> {
  const now = input.now.getTime();
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      error: heartbeatRuns.error,
      observedAt: sql<Date>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`.mapWith(heartbeatRuns.updatedAt),
      providerFailure: sql<unknown>`${heartbeatRuns.resultJson} -> 'providerFailure'`,
      retryNotBefore: sql<string | null>`${heartbeatRuns.resultJson} ->> 'retryNotBefore'`,
      connection: sql<unknown>`${heartbeatRuns.contextSnapshot} -> 'aiConnection'`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId),
      gte(heartbeatRuns.startedAt, new Date(now - EVIDENCE_WINDOW_MS)),
      or(
        eq(heartbeatRuns.status, "succeeded"),
        inArray(heartbeatRuns.errorCode, LIMIT_ERROR_CODES),
        inArray(sql<string>`${heartbeatRuns.resultJson} #>> '{providerFailure,category}'`, LIMIT_CATEGORIES),
      ),
    ))
    .orderBy(desc(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`))
    .limit(EVIDENCE_ROWS);
  const cleared = new Set<string>();
  const limits: ConnectionLimit[] = [];
  for (const row of rows) {
    const connection = record(row.connection);
    const provider = typeof connection.provider === "string" ? connection.provider : null;
    if (!provider) continue;
    const connectionId = typeof connection.connectionId === "string" ? connection.connectionId : null;
    const accountKey = `${provider}:${connectionId ?? ""}`;
    if (row.status === "succeeded") { cleared.add(accountKey); continue; }
    const failure = readProviderFailure(row.providerFailure);
    const text = [failure?.message, row.error].filter((v): v is string => typeof v === "string").join("\n");
    const scope = classifyUsageLimit(text);
    if (!scope) continue;
    if (scope.scope === "account" && cleared.has(accountKey)) continue;
    let resetAt = failure?.retryAt ? Date.parse(failure.retryAt) : Number.NaN;
    // The reset the adapter recorded with the failure, else the provider's own wording.
    if (!Number.isFinite(resetAt) && row.retryNotBefore) resetAt = Date.parse(row.retryNotBefore);
    if (!Number.isFinite(resetAt)) resetAt = parseProviderQuotaClockReset(text, row.observedAt)?.getTime() ?? Number.NaN;
    const resetReported = Number.isFinite(resetAt);
    if (!resetReported) resetAt = row.observedAt.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS;
    if (resetAt <= now) continue;
    limits.push({ provider, connectionId, scope, resetAt: new Date(resetAt), resetReported, sourceRunId: row.id, observedAt: row.observedAt });
  }
  return limits;
}

function containsRedaction(value: unknown): boolean {
  if (value === REDACTED_EVENT_VALUE) return true;
  if (Array.isArray(value)) return value.some(containsRedaction);
  if (value && typeof value === "object") return Object.values(value).some(containsRedaction);
  return false;
}

type EngineSource = { adapterConfig: Record<string, unknown>; aiConnection: Record<string, unknown> | null; origin: "current" | "saved" | "revision" };

/**
 * What the agent ran on that engine: its current settings, the copy the chain
 * kept when it left the engine, or the last configuration revision a person
 * made on it. A revision whose values were redacted cannot be restored.
 */
async function engineSource(db: Db, agent: Agent, chain: AiFallbackChain, engine: "claude" | "codex", onModelStep: boolean): Promise<EngineSource | null> {
  const adapterType = engine === "claude" ? "claude_local" : "codex_local";
  // On a model step the current Claude settings carry that step's model, not the agent's own.
  if (agent.adapterType === adapterType && !onModelStep) {
    return { adapterConfig: record(agent.adapterConfig), aiConnection: record(record(agent.runtimeConfig).aiConnection), origin: "current" };
  }
  const saved = chain.saved?.[engine];
  if (saved && Object.keys(saved).length > 0) {
    const savedConfig = record(saved);
    return { adapterConfig: record(savedConfig.adapterConfig), aiConnection: record(savedConfig.aiConnection), origin: "saved" };
  }
  const revisions = await db.select({ afterConfig: agentConfigRevisions.afterConfig }).from(agentConfigRevisions)
    .where(and(eq(agentConfigRevisions.companyId, agent.companyId), eq(agentConfigRevisions.agentId, agent.id),
      ne(agentConfigRevisions.source, AI_FALLBACK_REVISION_SOURCE)))
    .orderBy(desc(agentConfigRevisions.createdAt)).limit(50);
  for (const revision of revisions) {
    const after = record(revision.afterConfig);
    if (after.adapterType !== adapterType) continue;
    const adapterConfig = record(after.adapterConfig);
    const aiConnection = record(record(after.runtimeConfig).aiConnection);
    if (containsRedaction(adapterConfig) || containsRedaction(aiConnection)) return null;
    return { adapterConfig, aiConnection, origin: "revision" };
  }
  return null;
}

function describeStep(step: AiFallbackStep | undefined, index: number) {
  if (!step) return "outside the chain";
  return step.label ?? (step.engine === "codex" ? `Codex${step.model ? ` ${step.model}` : ""}` : `Claude${step.model ? ` ${step.model}` : ""}`) + ` (step ${index + 1})`;
}

export type AiFallbackPlan = {
  chain: AiFallbackChain;
  /** Index of the step the agent is on now, or -1 when its settings match no step. */
  current: number;
  /** The highest step that is usable now, or null when every usable step is out of allowance. */
  target: number | null;
  /** For each step: the reset that blocks it, or null when usable. Unusable steps are "unavailable". */
  blockedUntil: Array<Date | null | "unavailable">;
  sources: { claude: EngineSource | null; codex: EngineSource | null };
  limits: ConnectionLimit[];
  /** STUDIO-0142: what each Claude step's account read said, by step; null when not read or not a Claude step. */
  usage: Array<AccountUsageRead | null>;
};

function isModelStep(step: AiFallbackStep | undefined) {
  return step?.engine === "claude" && step.model !== undefined;
}

function currentStep(agent: Pick<Agent, "adapterType" | "adapterConfig" | "runtimeConfig">, chain: AiFallbackChain): number {
  if (agent.adapterType === "codex_local") return chain.steps.findIndex(step => step.engine === "codex");
  const binding = record(record(agent.runtimeConfig).aiConnection);
  const model = record(agent.adapterConfig).model;
  const exact = chain.steps.findIndex(step => step.engine === "claude" && step.connectionId === binding.connectionId && step.model !== undefined && step.model === model);
  if (exact >= 0) return exact;
  return chain.steps.findIndex(step => step.engine === "claude" && step.connectionId === binding.connectionId && step.model === undefined);
}

/**
 * `readUsage: false` judges with the cached reads only, for callers inside a
 * transaction or a retry schedule; the dispatch of a run reads.
 */
export async function planAiFallback(db: Db, agent: Agent, now: Date, options: { readUsage?: boolean } = {}): Promise<AiFallbackPlan | null> {
  const chain = readAiFallbackChain(agent);
  if (!chain) return null;
  const current = currentStep(agent, chain);
  if (current < 0) return null; // Settings changed by hand outside the chain: the chain stays out of the way.
  const onModelStep = isModelStep(chain.steps[current]);
  const [limits, claude, codex] = await Promise.all([
    activeConnectionLimits(db, { companyId: agent.companyId, agentId: agent.id, now }),
    engineSource(db, agent, chain, "claude", onModelStep),
    chain.steps.some(step => step.engine === "codex") ? engineSource(db, agent, chain, "codex", false) : Promise.resolve(null),
  ]);
  const last = chain.steps.length - 1;
  // STUDIO-0142: one read per account, shared by every agent, before the steps are judged.
  const reads = new Map<string, AccountUsageRead | null>();
  await Promise.all(chain.steps.map(async (step) => {
    if (step.engine !== "claude" || !claude) return;
    const key = `${step.connectionId}:${step.grantId}`;
    if (reads.has(key)) return;
    reads.set(key, null);
    const account = { companyId: agent.companyId, connectionId: step.connectionId, grantId: step.grantId };
    reads.set(key, options.readUsage === false ? cachedAccountUsage(account, { fresh: true }) : await readAccountUsageForPlan(db, account));
  }));
  const usage = chain.steps.map(step => step.engine === "claude" ? reads.get(`${step.connectionId}:${step.grantId}`) ?? null : null);
  const blockedUntil = chain.steps.map((step, index): Date | null | "unavailable" => {
    if (step.engine === "codex") {
      if (!codex) return "unavailable";
      const hits = limits.filter(limit => limit.provider === "openai");
      return hits.length ? new Date(Math.max(...hits.map(hit => hit.resetAt.getTime()))) : null;
    }
    if (!claude) return "unavailable";
    const model = String(step.model ?? claude.adapterConfig.model ?? "").toLowerCase();
    let hits = limits.filter(limit => limit.provider === "anthropic" && limit.connectionId === step.connectionId
      && (limit.scope.scope === "account" || (model !== "" && model.includes(limit.scope.model))));
    const judged = judgeAccountUsage(usage[index] ?? null, model, now);
    // A full account is passed over before any run fails there; never the last step, the chain's last resort.
    if (judged?.state === "full" && index !== last) return judged.until;
    // Under its limits: the account's failures no longer count. A model's failure counts until the read shows that model's window.
    // A run stopped after the read still counts: the read is older than what the run saw.
    if (judged?.state === "free") {
      const checkedAt = Date.parse(usage[index]!.checkedAt);
      hits = hits.filter(hit => (hit.scope.scope === "model" && !judged.coversModel) || !(hit.observedAt.getTime() <= checkedAt));
    }
    return hits.length ? new Date(Math.max(...hits.map(hit => hit.resetAt.getTime()))) : null;
  });
  const target = blockedUntil.findIndex(value => value === null);
  return { chain, current, target: target >= 0 ? target : null, blockedUntil, sources: { claude, codex }, limits, usage };
}

export type AiFallbackUsageStep = {
  index: number;
  connectionId: string;
  grantId: string;
  last: boolean;
  read: null | {
    status: AccountUsageRead["status"];
    errorCode: string | null;
    checkedAt: string;
    state: "full" | "free" | null;
    windows: Array<{ id: string; label: string; usedPercent: number | null; resetsAt: string | null }>;
  };
};

/**
 * STUDIO-0142: what the last read of each Claude step's account said, for the
 * chain's settings. Only the cache is consulted: showing the chain reads nothing.
 */
export function describeAiFallbackUsage(agent: Pick<Agent, "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig">, now: Date): AiFallbackUsageStep[] {
  const chain = readAiFallbackChain(agent);
  if (!chain) return [];
  const current = currentStep(agent, chain);
  const ownModel = agent.adapterType === "claude_local" && !isModelStep(chain.steps[current])
    ? record(agent.adapterConfig).model : record(record(chain.saved?.claude).adapterConfig).model;
  const last = chain.steps.length - 1;
  return chain.steps.flatMap((step, index): AiFallbackUsageStep[] => {
    if (step.engine !== "claude") return [];
    const read = cachedAccountUsage({ companyId: agent.companyId, connectionId: step.connectionId, grantId: step.grantId });
    const base = { index, connectionId: step.connectionId, grantId: step.grantId, last: index === last };
    if (!read) return [{ ...base, read: null }];
    const judged = judgeAccountUsage(read, String(step.model ?? ownModel ?? ""), now);
    return [{ ...base, read: {
      status: read.status, errorCode: read.errorCode, checkedAt: read.checkedAt, state: judged?.state ?? null,
      windows: (judged?.windows ?? []).map(limit => ({ id: limit.id, label: limit.label, usedPercent: limit.usedPercent, resetsAt: limit.resetsAt })),
    } }];
  });
}

/** The earliest reset among the steps that are out of allowance. */
export function earliestChainReset(plan: AiFallbackPlan): Date | null {
  const resets = plan.blockedUntil.filter((value): value is Date => value instanceof Date).map(value => value.getTime());
  return resets.length ? new Date(Math.min(...resets)) : null;
}

/**
 * The earliest reset of the chain, whether the provider reported it (else the
 * default wait was assumed), and the stopped run that reported it.
 */
export function earliestChainLimit(plan: AiFallbackPlan): { resetAt: Date; resetReported: boolean; sourceRunId: string | null } | null {
  const resetAt = earliestChainReset(plan);
  if (!resetAt) return null;
  const source = plan.limits.find(limit => limit.resetAt.getTime() === resetAt.getTime());
  return { resetAt, resetReported: source?.resetReported ?? false, sourceRunId: source?.sourceRunId ?? null };
}

/**
 * Moves the agent to the target step of its plan. Returns false when the agent
 * changed meanwhile; the caller then lets the next wake plan again.
 */
export async function applyAiFallbackStep(db: Db, agent: Agent, plan: AiFallbackPlan, input: { runId: string; now: Date }): Promise<boolean> {
  const target = plan.target;
  if (target === null || target === plan.current) return false;
  const step = plan.chain.steps[target]!;
  const runtimeConfig = { ...record(agent.runtimeConfig) };
  const leaving = agent.adapterType === "claude_local" ? "claude" : "codex";
  const saved = { ...(plan.chain.saved ?? {}) };
  let adapterType = agent.adapterType;
  let adapterConfig: Record<string, unknown> | undefined;
  if (step.engine === "claude") {
    // The agent's own Claude settings; a model step only changes the model.
    adapterConfig = { ...plan.sources.claude!.adapterConfig };
    if (step.model) adapterConfig.model = step.model;
    runtimeConfig.aiConnection = { provider: "anthropic", method: "subscription", mode: "shared", connectionId: step.connectionId, grantId: step.grantId };
    adapterType = "claude_local";
  } else {
    const source = plan.sources.codex!;
    adapterConfig = { ...source.adapterConfig };
    if (step.model) adapterConfig.model = step.model;
    if (step.effort) { adapterConfig.modelReasoningEffort = step.effort; delete adapterConfig.reasoningEffort; }
    runtimeConfig.aiConnection = source.aiConnection && Object.keys(source.aiConnection).length > 0
      ? source.aiConnection : { provider: "openai", method: "subscription", mode: "responsible_user" };
    adapterType = "codex_local";
  }
  // Keep exactly what the agent ran on the engine it leaves; a model step is not the agent's own Claude settings.
  if (!isModelStep(plan.chain.steps[plan.current])) {
    saved[leaving] = { adapterConfig: record(agent.adapterConfig), aiConnection: record(record(agent.runtimeConfig).aiConnection) };
  }
  const unchanged = adapterType === agent.adapterType && JSON.stringify(adapterConfig) === JSON.stringify(agent.adapterConfig)
    && JSON.stringify(runtimeConfig.aiConnection) === JSON.stringify(record(agent.runtimeConfig).aiConnection);
  if (unchanged) return false; // Two steps resolve to the same settings: nothing to move.
  runtimeConfig.aiFallback = { ...record(runtimeConfig.aiFallback), saved };
  const patch: Record<string, unknown> = { runtimeConfig };
  if (adapterType !== agent.adapterType) patch.adapterType = adapterType;
  if (adapterConfig && JSON.stringify(adapterConfig) !== JSON.stringify(agent.adapterConfig)) patch.adapterConfig = adapterConfig;
  try {
    await agentService(db).update(agent.id, patch, {
      expectedConfiguration: {
        adapterType: agent.adapterType, adapterConfig: agent.adapterConfig,
        runtimeConfig: agent.runtimeConfig, defaultEnvironmentId: agent.defaultEnvironmentId,
      },
      recordRevision: { source: AI_FALLBACK_REVISION_SOURCE, createdByAgentId: null, createdByUserId: null },
    });
  } catch (err) {
    logger.warn({ err, agentId: agent.id, runId: input.runId }, "AI fallback step could not be applied");
    return false;
  }
  const from = plan.chain.steps[plan.current];
  const blocked = plan.blockedUntil[plan.current];
  await logActivity(db, {
    companyId: agent.companyId, actorType: "system", actorId: "system", action: "agent.updated",
    entityType: "agent", entityId: agent.id, agentId: agent.id, runId: input.runId,
    details: {
      aiFallback: {
        kind: target > plan.current ? "switch" : "return",
        agentName: agent.name,
        fromStep: plan.current + 1, toStep: target + 1,
        from: describeStep(from, plan.current), to: describeStep(step, target),
        fromResetAt: blocked instanceof Date ? blocked.toISOString() : null,
        recordedAt: input.now.toISOString(),
      },
    },
  }).catch((err: unknown) => logger.warn({ err, agentId: agent.id }, "failed to record the AI fallback step"));
  return true;
}

/** One alert per agent and reset when every step of the chain is out of allowance. */
export async function recordAiFallbackChainFull(db: Db, agent: Agent, plan: AiFallbackPlan, input: { runId: string; resetAt: Date; now: Date }) {
  const resetAt = input.resetAt.toISOString();
  const [already] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, agent.companyId), eq(activityLog.entityId, agent.id), eq(activityLog.action, "agent.updated"),
    gte(activityLog.createdAt, new Date(input.now.getTime() - EVIDENCE_WINDOW_MS)),
    sql`${activityLog.details} -> 'aiFallback' ->> 'kind' = 'chain_full'`,
    sql`${activityLog.details} -> 'aiFallback' ->> 'resetAt' = ${resetAt}`,
  )).limit(1);
  if (already) return;
  await logActivity(db, {
    companyId: agent.companyId, actorType: "system", actorId: "system", action: "agent.updated",
    entityType: "agent", entityId: agent.id, agentId: agent.id, runId: input.runId,
    details: {
      aiFallback: {
        kind: "chain_full", agentName: agent.name, fromStep: plan.current + 1,
        from: describeStep(plan.chain.steps[plan.current], plan.current), resetAt, recordedAt: input.now.toISOString(),
      },
    },
  }).catch((err: unknown) => logger.warn({ err, agentId: agent.id }, "failed to record the full AI fallback chain"));
}

/** True when the agent's chain has a usable step other than the one it is on. */
export async function aiFallbackHasUsableStep(db: Db, agent: Agent, now: Date): Promise<boolean> {
  const plan = await planAiFallback(db, agent, now, { readUsage: false });
  return Boolean(plan && plan.target !== null && plan.target !== plan.current);
}

/**
 * A run stopped on a real usage limit, as the chain reads it: a quota failure
 * whose provider wording is a usage limit, not a passing saturation.
 */
export function isAiFallbackLimitStop(run: Pick<typeof heartbeatRuns.$inferSelect, "status" | "errorCode" | "error" | "resultJson">): boolean {
  if (run.status !== "failed") return false;
  const result = record(run.resultJson);
  const failure = readProviderFailure(result.providerFailure);
  if (result.errorFamily !== "provider_quota" && !LIMIT_ERROR_CODES.includes(run.errorCode ?? "")
    && !LIMIT_CATEGORIES.includes(failure?.category ?? "")) return false;
  return classifyUsageLimit([failure?.message, run.error].filter((v): v is string => typeof v === "string").join("\n")) !== null;
}

export type AiFallbackRetryDecision = { kind: "move" } | { kind: "full"; resetAt: Date } | null;

/**
 * How the retry of a run stopped on a usage limit is scheduled for an agent
 * with a chain: at once when another step is usable; at the earliest reset of
 * the chain when every step is out of allowance, with one chain_full alert.
 */
export async function aiFallbackRetryDecision(db: Db, agent: Agent, input: { runId: string; now: Date }): Promise<AiFallbackRetryDecision> {
  const plan = await planAiFallback(db, agent, input.now, { readUsage: false });
  if (!plan) return null;
  if (plan.target !== null) return plan.target !== plan.current ? { kind: "move" } : null;
  const resetAt = earliestChainReset(plan);
  if (!resetAt) return null;
  await recordAiFallbackChainFull(db, agent, plan, { runId: input.runId, resetAt, now: input.now });
  return { kind: "full", resetAt };
}
