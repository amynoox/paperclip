import { z } from "zod";
import { and, desc, eq, gte, inArray, ne, or, sql } from "drizzle-orm";
import { activityLog, agentConfigRevisions, agents, heartbeatRuns, toolConnections, type Db } from "@paperclipai/db";
import { readProviderFailure } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "./system-recovery-state.js";
import { parseProviderQuotaClockReset } from "./provider-quota-reset.js";
import { logActivity } from "./activity-log.js";
import { agentService } from "./agents.js";
import {
  accountUsageState, cachedAccountUsage, judgeAccountUsage, readAccountUsageForPlan,
  type AccountUsageRead, type AiFallbackUsageState,
} from "./ai-fallback-usage.js";
import { connectionRunUsage, readClaudeRunRateLimit, type ConnectionRunUsage } from "./ai-fallback-run-usage.js";

/**
 * STUDIO-0138: an ordered chain of AI accounts for one agent. When a run stops
 * on a real usage limit, the agent moves to the next step whose account is not
 * known to be out of allowance, and comes back up the chain once the provider's
 * reported reset has passed. Every move happens before a run starts, never
 * during one. The evidence is the agent's own stopped runs and, for Claude
 * subscription steps, the usage each account reports (STUDIO-0142): a step the
 * read shows under its limits is free again at once, a step it shows full is
 * passed over without a failed run. The last step is never judged full by the
 * read: it is the last resort, paid credits included. On the last step, usage
 * included in the subscription and usage that consumes paid credits are told
 * apart, and only the latter is reported (the owner's rule of 4 Dec 2026).
 */

type Agent = typeof agents.$inferSelect;

export const AI_FALLBACK_REVISION_SOURCE = "ai_fallback";
/** Weekly limits reset within seven days; older evidence is ignored. */
const EVIDENCE_WINDOW_MS = 8 * 24 * 60 * 60_000;
const EVIDENCE_ROWS = 200;
/** How far back a paid credits episode is looked for. */
const EPISODE_WINDOW_MS = 31 * 24 * 60 * 60_000;
const EPISODE_ROWS = 50;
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
  /** STUDIO-0142: included usage, paid credits, no credits or unknown, by Claude step for the role's model; null for Codex. */
  usageState: Array<AiFallbackStepUsage | null>;
};

export type AiFallbackStepUsage = {
  state: AiFallbackUsageState;
  /** When the role's windows on that account are expected under their limits again; null when not full or not known. */
  until: string | null;
  checkedAt: string | null;
  /** Why the state is unknown: a code, never the provider's text. */
  errorCode: string | null;
  /** STUDIO-0144: the usage read of the account, or the latest run made on it when the read cannot tell. */
  source: "usage_read" | "run" | null;
};

function stepUsage(read: AccountUsageRead | null, model: string, now: Date, run: ConnectionRunUsage | null = null): AiFallbackStepUsage {
  const judged = accountUsageState(read, model, now);
  // STUDIO-0144: the read decides when it can; otherwise what the account said in its latest run.
  if (judged.state === "unknown" && run) {
    return { state: run.state, until: run.until?.toISOString() ?? null, checkedAt: run.observedAt.toISOString(), errorCode: null, source: "run" };
  }
  let errorCode: string | null = null;
  if (judged.state === "unknown") {
    if (!read) errorCode = "not_read";
    else if (read.status !== "ok") errorCode = read.errorCode ?? read.status;
    else errorCode = judged.until ? "overage_unreported" : "no_usage_window";
  }
  return { state: judged.state, until: judged.until?.toISOString() ?? null, checkedAt: read?.checkedAt ?? null, errorCode, source: read ? "usage_read" : null };
}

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
  const claudeConnections = chain.steps.flatMap(step => step.engine === "claude" ? [step.connectionId] : []);
  const [limits, claude, codex, runUsage] = await Promise.all([
    activeConnectionLimits(db, { companyId: agent.companyId, agentId: agent.id, now }),
    engineSource(db, agent, chain, "claude", onModelStep),
    chain.steps.some(step => step.engine === "codex") ? engineSource(db, agent, chain, "codex", false) : Promise.resolve(null),
    // STUDIO-0144: missing run evidence must not stop the chain; it then behaves as before.
    connectionRunUsage(db, { companyId: agent.companyId, connectionIds: claudeConnections, now })
      .catch((err: unknown) => {
        logger.warn({ err, agentId: agent.id }, "AI fallback run usage unavailable");
        return new Map<string, ConnectionRunUsage>();
      }),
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
  const modelOf = (step: AiFallbackStep) => String(step.model ?? claude?.adapterConfig.model ?? "").toLowerCase();
  const usageState = chain.steps.map((step, index) => step.engine === "claude" && claude ? stepUsage(usage[index] ?? null, modelOf(step), now, runUsage.get(step.connectionId) ?? null) : null);
  const blockedUntil = chain.steps.map((step, index): Date | null | "unavailable" => {
    if (step.engine === "codex") {
      if (!codex) return "unavailable";
      const hits = limits.filter(limit => limit.provider === "openai");
      return hits.length ? new Date(Math.max(...hits.map(hit => hit.resetAt.getTime()))) : null;
    }
    if (!claude) return "unavailable";
    const model = modelOf(step);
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
    // STUDIO-0144: when the read cannot tell, the latest run on the account decides.
    const run = judged ? null : runUsage.get(step.connectionId) ?? null;
    if (run?.state === "included") {
      // A later run on included usage: the account's older failures no longer count; a model's failure still does.
      hits = hits.filter(hit => hit.scope.scope === "model" || hit.observedAt.getTime() >= run.observedAt.getTime());
    }
    const resets = hits.map(hit => hit.resetAt.getTime());
    // Included usage spent (paid credits in use, or the limit reached): the step is left until it comes back. Never the last step.
    if (run && run.state !== "included" && run.until && index !== last) resets.push(run.until.getTime());
    return resets.length ? new Date(Math.max(...resets)) : null;
  });
  const target = blockedUntil.findIndex(value => value === null);
  return { chain, current, target: target >= 0 ? target : null, blockedUntil, sources: { claude, codex }, limits, usage, usageState };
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
        // Arriving on the last step with included usage is silent: only paid credits are reported, by their own activity.
        lastStep: target === plan.chain.steps.length - 1,
        usageState: plan.usageState[target] ?? null,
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

export type AiFallbackPaidCreditsKind = "paid_credits" | "paid_credits_unknown" | "paid_credits_end";
const EPISODE_BOUNDARIES = new Set(["switch", "return", "paid_credits_end"]);
const paidCreditsQueue = new Map<string, Promise<unknown>>();

/**
 * The owner's rule of 4 Dec 2026, for an agent on the last step of its chain
 * (a Claude account that may continue on paid credits). One `paid_credits`
 * alert per episode when the read shows the account full and continuing on
 * paid credits; one `paid_credits_unknown` when the read cannot tell; one
 * `paid_credits_end` when the read shows included usage again after either.
 * Included usage and an account that stops at its limit (no credits) write
 * nothing. An episode starts at the agent's last move in the chain or at the
 * last `paid_credits_end`. No account address and no credential are written.
 * One agent's records are written one at a time in this process.
 */
export function recordAiFallbackPaidCredits(db: Db, agent: Agent, plan: AiFallbackPlan, input: { runId: string; now: Date }):
  Promise<AiFallbackPaidCreditsKind | null> {
  const previous = paidCreditsQueue.get(agent.id) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => writePaidCredits(db, agent, plan, input));
  const settled = next.catch(() => undefined);
  paidCreditsQueue.set(agent.id, settled);
  void settled.then(() => { if (paidCreditsQueue.get(agent.id) === settled) paidCreditsQueue.delete(agent.id); });
  return next;
}

async function writePaidCredits(db: Db, agent: Agent, plan: AiFallbackPlan, input: { runId: string; now: Date }):
  Promise<AiFallbackPaidCreditsKind | null> {
  const last = plan.chain.steps.length - 1;
  const step = plan.chain.steps[last];
  const usage = plan.usageState[last];
  if (plan.current !== last || step?.engine !== "claude" || !usage) return null;
  if (usage.state === "no_credits") return null;
  // STUDIO-0144: a state told by a run is reported by the run itself (paid_credits_run), never twice.
  if (usage.source === "run") return null;
  const rows = await db.select({ details: activityLog.details }).from(activityLog).where(and(
    eq(activityLog.companyId, agent.companyId), eq(activityLog.entityId, agent.id), eq(activityLog.action, "agent.updated"),
    gte(activityLog.createdAt, new Date(input.now.getTime() - EPISODE_WINDOW_MS)),
    sql`${activityLog.details} -> 'aiFallback' ->> 'kind' in ('switch', 'return', 'paid_credits', 'paid_credits_unknown', 'paid_credits_end')`,
  )).orderBy(desc(activityLog.createdAt)).limit(EPISODE_ROWS);
  const episode = new Set<string>();
  for (const row of rows) {
    const kind = String(record(record(row.details).aiFallback).kind ?? "");
    if (EPISODE_BOUNDARIES.has(kind)) break;
    episode.add(kind);
  }
  let kind: AiFallbackPaidCreditsKind | null = null;
  if (usage.state === "included") kind = episode.size > 0 ? "paid_credits_end" : null;
  else if (usage.state === "paid_credits") kind = episode.has("paid_credits") ? null : "paid_credits";
  else if (usage.state === "unknown") kind = episode.size > 0 ? null : "paid_credits_unknown";
  if (!kind) return null;
  await logActivity(db, {
    companyId: agent.companyId, actorType: "system", actorId: "system", action: "agent.updated",
    entityType: "agent", entityId: agent.id, agentId: agent.id, runId: input.runId,
    details: {
      aiFallback: {
        kind, agentName: agent.name, step: last + 1, stepLabel: describeStep(step, last), lastStep: true,
        usageState: usage.state, model: String(step.model ?? plan.sources.claude?.adapterConfig.model ?? "") || null,
        includedAgainAt: usage.until, checkedAt: usage.checkedAt, errorCode: usage.errorCode,
        recordedAt: input.now.toISOString(),
      },
    },
  });
  return kind;
}

const paidCreditsRunQueue = new Map<string, Promise<unknown>>();
const RUN_FINISHED = ["succeeded", "failed", "timed_out"];

function runConnection(contextSnapshot: unknown): string | null {
  const connection = record(record(contextSnapshot).aiConnection);
  return connection.provider === "anthropic" && typeof connection.connectionId === "string" ? connection.connectionId : null;
}

/**
 * STUDIO-0144, the owner's rule of 4 Dec 2026: included subscription usage and
 * usage that consumes paid credits are never mixed. A finished run that itself
 * reported paid credits in use (`claudeRateLimit.overageSeen`) writes one
 * `paid_credits_run` activity, for any agent on a Claude account, with or
 * without a chain, "Studio Anthropic" included. Runs on included usage write
 * nothing. One record per streak: none when the agent's previous finished run
 * on the same account already reported paid credits. A run without the event,
 * or with a shape not known, writes nothing. No account address and no
 * credential are written. One agent's records are written one at a time here.
 */
export function recordPaidCreditsRun(db: Db, agent: Agent, run: Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "status" | "contextSnapshot" | "resultJson" | "finishedAt" | "updatedAt">, now: Date): Promise<boolean> {
  const previous = paidCreditsRunQueue.get(agent.id) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => writePaidCreditsRun(db, agent, run, now));
  const settled = next.catch(() => undefined);
  paidCreditsRunQueue.set(agent.id, settled);
  void settled.then(() => { if (paidCreditsRunQueue.get(agent.id) === settled) paidCreditsRunQueue.delete(agent.id); });
  return next;
}

async function writePaidCreditsRun(db: Db, agent: Agent, run: Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "status" | "contextSnapshot" | "resultJson" | "finishedAt" | "updatedAt">, now: Date): Promise<boolean> {
  if (!RUN_FINISHED.includes(run.status)) return false;
  const rateLimit = readClaudeRunRateLimit(record(run.resultJson).claudeRateLimit);
  if (!rateLimit?.overageSeen) return false;
  const connectionId = runConnection(run.contextSnapshot);
  const observedAt = run.finishedAt ?? run.updatedAt;
  const earlier = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot, resultJson: heartbeatRuns.resultJson })
    .from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, agent.companyId), eq(heartbeatRuns.agentId, agent.id), ne(heartbeatRuns.id, run.id),
      inArray(heartbeatRuns.status, RUN_FINISHED),
      gte(heartbeatRuns.startedAt, new Date(now.getTime() - EVIDENCE_WINDOW_MS)),
      sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt}) <= ${observedAt.toISOString()}::timestamptz`,
      sql`${heartbeatRuns.resultJson} ? 'claudeRateLimit'`,
    )).orderBy(desc(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`)).limit(EPISODE_ROWS);
  const before = earlier.find(row => runConnection(row.contextSnapshot) === connectionId);
  // The streak goes on: already reported by the run that started it.
  if (before && readClaudeRunRateLimit(record(before.resultJson).claudeRateLimit)?.overageSeen) return false;
  const chain = readAiFallbackChain(agent);
  const index = chain && connectionId
    ? chain.steps.findIndex(step => step.engine === "claude" && step.connectionId === connectionId) : -1;
  const step = index >= 0 ? chain!.steps[index] : undefined;
  // The account's name as the studio gave it ("Studio Anthropic"), never its id or address.
  const [connection] = connectionId
    ? await db.select({ name: toolConnections.name }).from(toolConnections)
      .where(and(eq(toolConnections.companyId, agent.companyId), eq(toolConnections.id, connectionId))).limit(1)
    : [];
  await logActivity(db, {
    companyId: agent.companyId, actorType: "system", actorId: "system", action: "agent.updated",
    entityType: "agent", entityId: agent.id, agentId: agent.id, runId: run.id,
    details: {
      aiFallback: {
        // The fields of the usage-read paid_credits record, plus what only a run can tell.
        kind: "paid_credits_run", step: step ? index + 1 : null,
        model: String((step?.engine === "claude" ? step.model : undefined) ?? record(agent.adapterConfig).model ?? "") || null,
        lastStep: step ? index === chain!.steps.length - 1 : null, agentName: agent.name,
        checkedAt: observedAt.toISOString(), errorCode: null, stepLabel: step ? describeStep(step, index) : null,
        recordedAt: now.toISOString(), usageState: rateLimit.isUsingOverage === true ? "paid_credits" : "included",
        includedAgainAt: rateLimit.resetsAt,
        runId: run.id, connectionName: connection?.name ?? null, usingPaidCreditsAtEnd: rateLimit.isUsingOverage === true,
        rateLimitType: rateLimit.rateLimitType, overageStatus: rateLimit.overageStatus,
      },
    },
  });
  return true;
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
