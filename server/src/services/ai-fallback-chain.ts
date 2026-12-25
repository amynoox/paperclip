import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { and, desc, eq, gte, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { activityLog, agentConfigRevisions, agents, connectionGrants, heartbeatRuns, toolConnections, type Db } from "@paperclipai/db";
import { aiRuntimeConnectionBindingSchema, readProviderFailure, type AiLimitBlock } from "@paperclipai/shared";
import { HttpError, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "./system-recovery-state.js";
import { parseProviderQuotaClockReset } from "./provider-quota-reset.js";
import { logActivity } from "./activity-log.js";
import { agentService } from "./agents.js";
import { aiConnectionService } from "./ai-connections.js";
import {
  accountUsageState, cachedAccountUsage, judgeAccountUsage, lastFullAccountUsage, lastKnownAccountUsage, readAccountUsageForPlan,
  type AccountUsageRead, type AiFallbackUsageState,
} from "./ai-fallback-usage.js";
import { connectionRunUsage, readClaudeRunRateLimit, type ConnectionRunUsage, type ConnectionRunUsageLookup } from "./ai-fallback-run-usage.js";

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
 *
 * STUDIO-0145: the chain is the role's AI settings. Step 1 is what the role
 * runs on while it has included usage: a chain saved with no live run is
 * applied at once, and with a live run it is marked (`pendingApply`) and
 * applied before the next run starts. Steps may set a Claude effort, a Codex
 * model and effort, and a company-shared OpenAI subscription for Codex, read
 * like a Claude account. The code never changes the chain itself. A role whose
 * settings were changed by hand to match no step is left alone, as before.
 *
 * STUDIO-0201: a step is judged on its own account and model only. A limit of
 * one Claude model closes the step for that model. A Codex step on the role's
 * own sign-in is judged on the account that sign-in means now, so a limit of
 * the previous default account no longer holds the role.
 *
 * STUDIO-0204: that account is chosen by the same selection a run makes when it
 * starts, and read like a named one. A step whose account a run could not use
 * (removed, turned off, not open to the role, no default account) is
 * unavailable. Work that is held is judged again when an account changes, by
 * heartbeat/held-account-recheck.ts.
 */

type Agent = typeof agents.$inferSelect;
/** What the chain reads of a role; the routes hold a wider shape of it than the row. */
type ChainAgent = Pick<Agent, "id" | "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig">;

export const AI_FALLBACK_REVISION_SOURCE = "ai_fallback";
/** Weekly limits reset within seven days; older evidence is ignored. */
const EVIDENCE_WINDOW_MS = 8 * 24 * 60 * 60_000;
const EVIDENCE_ROWS = 200;
/** How far back a paid credits episode is looked for. */
const EPISODE_WINDOW_MS = 31 * 24 * 60 * 60_000;
const EPISODE_ROWS = 50;
/** STUDIO-0201: how long a last step that keeps stopping although it reads as having credits is left, at first and at most. */
const CREDITS_RETRY_MS = 15 * 60_000;
const CREDITS_RETRY_MAX_MS = 2 * 60 * 60_000;
/** Runs of one role that stop within this time of each other stopped together: one attempt, not several. */
const SAME_STOP_MS = 60_000;
/** The last one is what runs before STUDIO-0201 kept for an organisation's spend limit; their wording decides. */
const LIMIT_ERROR_CODES = ["provider_quota", "native_provider_usage_limit", "claude_transient_upstream"];
const LIMIT_CATEGORIES = ["quota_exhausted", "rate_limit"];

const label = z.string().trim().min(1).max(80).optional();
const model = z.string().trim().min(1).max(128).optional();
const effort = z.string().trim().min(1).max(32).optional();
export const aiFallbackStepSchema = z.discriminatedUnion("engine", [
  z.object({
    engine: z.literal("claude"),
    connectionId: z.string().uuid(),
    grantId: z.string().uuid(),
    /** Optional model for this step, e.g. a lighter model on the same account. Absent: the role's own. */
    model,
    /** STUDIO-0145: optional effort for this step (the Claude `effort` setting). Absent: the role's own. */
    effort,
    label,
  }).strict(),
  z.object({
    engine: z.literal("codex"),
    /**
     * STUDIO-0145: a company-shared OpenAI subscription. Absent: the role's own
     * sign-in (its responsible user's binding), as before.
     */
    connectionId: z.string().uuid().optional(),
    grantId: z.string().uuid().optional(),
    /** Defaults to the model and effort the agent last had on Codex. */
    model,
    effort,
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
  /**
   * STUDIO-0145, written by the server when the chain is saved: the role goes to
   * the chain's highest usable step before its next run, even when its present
   * settings match no step. It says where the role's own settings of the engine
   * it runs on are: in its present settings ("current"), or in `saved` when it
   * was on a step that set a model, an effort or an account ("saved").
   */
  pendingApply: z.enum(["current", "saved"]).optional(),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.steps.forEach((step, index) => {
    const key = stepKey(step);
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["steps", index], message: `Step ${index + 1} repeats an earlier step (same engine, account, model and effort)` });
    seen.add(key);
    if (step.engine === "codex" && (step.connectionId === undefined) !== (step.grantId === undefined)) {
      ctx.addIssue({ code: "custom", path: ["steps", index], message: `Step ${index + 1}: a Codex account needs both its connection and its grant` });
    }
  });
  if (value.enabled && value.steps.length < 2) ctx.addIssue({ code: "custom", path: ["steps"], message: "A chain in use needs at least two steps" });
});
export type AiFallbackChain = z.infer<typeof aiFallbackChainSchema>;

/** Two steps are the same when engine, account, model and effort are; an absent value is the role's own. */
export function aiFallbackStepKey(step: AiFallbackStep) {
  const account = step.connectionId ?? "own";
  return `${step.engine}:${account}:${step.model ?? ""}:${step.effort ?? ""}`;
}
const stepKey = aiFallbackStepKey;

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

/** STUDIO-0204: the chain decides which account this role uses: it is on, and the role is not on a connection pool. */
export function agentFollowsChain(agent: Pick<Agent, "adapterType" | "runtimeConfig">): boolean {
  return readAiFallbackChain(agent) !== null && record(record(agent.runtimeConfig).aiConnection).mode !== "router";
}

const NOT_A_LIMIT = /at\s+capacity|try\s+a\s+different\s+model|overloaded|temporarily\s+unavailable|high\s+demand/i;
const MODEL_LIMIT = /you(?:'|’)ve\s+hit\s+your\s+([a-z][\w.-]*)\s+limit/i;
/** "You've hit your org's monthly spend limit ... your Fable limit resets Dec 25 at 9pm": the model it names is the one that stopped. */
const SPEND_LIMIT = /you(?:'|’)ve\s+hit\s+your\s+(?:org(?:anization)?(?:'|’)s\s+)?(?:monthly\s+)?(?:spend(?:ing)?|usage)\s+limit/i;
const NAMED_LIMIT_RESET = /\byour\s+([a-z][\w.-]*)\s+limit\s+resets?\b/i;
const GENERIC_LIMIT_WORDS = new Set(["weekly", "usage", "session", "daily", "monthly", "5-hour", "hourly", "rate", "spend", "spending"]);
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
  if (SPEND_LIMIT.test(text)) {
    // Paid usage is refused; the included usage of the other models is not concerned.
    const named = NAMED_LIMIT_RESET.exec(text)?.[1]?.toLowerCase();
    return named && !GENERIC_LIMIT_WORDS.has(named) ? { scope: "model", model: named } : { scope: "account" };
  }
  return ACCOUNT_LIMIT.test(text) ? { scope: "account" } : null;
}

export type ConnectionLimit = {
  provider: string;
  connectionId: string | null;
  grantId: string | null;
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
    const grantId = typeof connection.grantId === "string" ? connection.grantId : null;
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
    limits.push({ provider, connectionId, grantId, scope, resetAt: new Date(resetAt), resetReported, sourceRunId: row.id, observedAt: row.observedAt });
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
async function engineSource(db: Db, agent: ChainAgent, chain: AiFallbackChain, engine: "claude" | "codex", onStepSettings: boolean): Promise<EngineSource | null> {
  const adapterType = engine === "claude" ? "claude_local" : "codex_local";
  // On a step that sets a model, an effort or an account, the current settings carry that step's values, not the agent's own.
  if (agent.adapterType === adapterType && !onStepSettings) {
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

/** How a step is written where every member of the company reads it: never a person's own account by name, nor an address. */
function describeStep(step: AiFallbackStep | undefined, index: number, personal = false) {
  if (!step) return "outside the chain";
  if (personal && step.connectionId) return `Personal account (step ${index + 1})`;
  const details = [step.model, step.effort].filter((value): value is string => Boolean(value)).join(" ");
  return (step.label?.includes("@") ? undefined : step.label) ?? `${step.engine === "codex" ? "Codex" : "Claude"}${details ? ` ${details}` : ""}` + ` (step ${index + 1})`;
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
  /** STUDIO-0142: what each readable step's account read said, by step; null when not read or not readable. */
  usage: Array<AccountUsageRead | null>;
  /** STUDIO-0142: included usage, paid credits, no credits or unknown, by readable step for the role's model; null otherwise. */
  usageState: Array<AiFallbackStepUsage | null>;
  /** STUDIO-0204: the account each step runs on, whose usage can be read; null when it cannot be told or used. */
  accounts: Array<StepAccount | null>;
  /** STUDIO-0203: what the role is bound to on each step; null when the step's engine has no settings. */
  bindings: Array<Record<string, unknown> | null>;
  /** STUDIO-0145: the agent's present settings are its own for its engine (not a step's model, effort or account). */
  ownSettingsCurrent: boolean;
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

/**
 * A step that sets something of its own (a model, an effort, or for Codex a
 * shared account): while the agent is on it, its settings are not its own.
 */
function stepOverrides(step: AiFallbackStep | undefined) {
  if (!step) return false;
  return step.model !== undefined || step.effort !== undefined || (step.engine === "codex" && step.connectionId !== undefined);
}

/** The effort the agent runs with: Claude's `effort`, Codex's `modelReasoningEffort` (or the legacy `reasoningEffort`). */
function agentEffort(adapterType: string, adapterConfig: unknown): string | undefined {
  const config = record(adapterConfig);
  const value = adapterType === "codex_local" ? config.modelReasoningEffort ?? config.reasoningEffort : config.effort;
  return typeof value === "string" && value ? value : undefined;
}

function codexAccounts(chain: AiFallbackChain) {
  return new Set(chain.steps.flatMap(step => step.engine === "codex" && step.connectionId ? [step.connectionId] : []));
}

/** The account a step names: a Claude step's, or a Codex step's shared OpenAI subscription. */
function readableAccount(step: AiFallbackStep): { connectionId: string; grantId: string } | null {
  if (step.engine === "claude") return { connectionId: step.connectionId, grantId: step.grantId };
  return step.connectionId && step.grantId ? { connectionId: step.connectionId, grantId: step.grantId } : null;
}

/**
 * The step the agent's present settings are on: same engine and account, and
 * the step's model and effort when it sets them (an absent one is the role's
 * own, so it matches any). The most specific match wins, then the first.
 */
function currentStep(agent: Pick<Agent, "adapterType" | "adapterConfig" | "runtimeConfig">, chain: AiFallbackChain): number {
  const binding = record(record(agent.runtimeConfig).aiConnection);
  const config = record(agent.adapterConfig);
  const model = typeof config.model === "string" ? config.model : undefined;
  const effort = agentEffort(agent.adapterType, config);
  let candidates: number[];
  if (agent.adapterType === "codex_local") {
    const accounts = codexAccounts(chain);
    // On one of the OpenAI accounts the chain names, or else on the role's own sign-in.
    const account = (binding.mode === "shared" || binding.mode === "delegated") && typeof binding.connectionId === "string" && accounts.has(binding.connectionId)
      ? binding.connectionId : undefined;
    candidates = chain.steps.flatMap((step, index) => step.engine === "codex" && step.connectionId === account ? [index] : []);
  } else if (agent.adapterType === "claude_local") {
    candidates = chain.steps.flatMap((step, index) => step.engine === "claude" && step.connectionId === binding.connectionId ? [index] : []);
  } else return -1;
  let best = -1;
  let bestScore = -1;
  for (const index of candidates) {
    const step = chain.steps[index]!;
    if (step.model !== undefined && step.model !== model) continue;
    if (step.effort !== undefined && step.effort !== effort) continue;
    const score = (step.model !== undefined ? 1 : 0) + (step.effort !== undefined ? 1 : 0);
    if (score > bestScore) { best = index; bestScore = score; }
  }
  // As before STUDIO-0145: a Codex agent on the account of a Codex step is on that step, whatever its model.
  if (best < 0 && agent.adapterType === "codex_local" && candidates.length) return candidates[0]!;
  return best;
}

type StepAccount = { connectionId: string; grantId: string };

/** STUDIO-0201: the person a run is for; with no run at hand, the person of the role's latest run. */
async function personOf(db: Db, agent: Agent, responsibleUserId: string | null | undefined): Promise<string | null> {
  if (responsibleUserId) return responsibleUserId;
  const [run] = await db.select({ userId: heartbeatRuns.responsibleUserId }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, agent.companyId), eq(heartbeatRuns.agentId, agent.id), isNotNull(heartbeatRuns.responsibleUserId)))
    .orderBy(desc(heartbeatRuns.createdAt)).limit(1);
  return run?.userId ?? null;
}

/**
 * STUDIO-0204: the account a run of the role would use with this binding, by the
 * selection a run makes when it starts: there is one rule, in ai-connections.ts.
 * `usable` is false when that selection refuses it. With no person known, or for
 * an account this server has no record of, nothing is decided: `account` is then
 * the one the binding names, if any.
 */
async function accountOfBinding(db: Db, agent: ChainAgent, userId: string | null, engine: "claude" | "codex", model: unknown,
  binding: Record<string, unknown>): Promise<{ account: StepAccount | null; usable: boolean }> {
  const named = typeof binding.connectionId === "string" && typeof binding.grantId === "string"
    ? { connectionId: binding.connectionId, grantId: binding.grantId } : null;
  const parsed = aiRuntimeConnectionBindingSchema.safeParse(binding);
  if (!userId || !parsed.success || parsed.data.mode === "router") return { account: named, usable: true };
  try {
    const { connection, grant } = await aiConnectionService(db).select({ companyId: agent.companyId, agentId: agent.id, userId,
      adapterType: engine === "claude" ? "claude_local" : "codex_local", model, binding: parsed.data });
    return { account: { connectionId: connection.id, grantId: grant.id }, usable: true };
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    if (named && record(err.details).code === "ai_connection_missing") {
      const [known] = await db.select({ id: toolConnections.id }).from(toolConnections)
        .where(and(eq(toolConnections.companyId, agent.companyId), eq(toolConnections.id, named.connectionId))).limit(1);
      if (!known) return { account: named, usable: true };
    }
    return { account: null, usable: false };
  }
}

/** What the role is bound to on a step that names its account: a person's own account serves that person's runs only. */
function namedBinding(step: AiFallbackStep, personal: boolean): Record<string, unknown> {
  return { provider: step.engine === "claude" ? "anthropic" : "openai", method: "subscription", mode: personal ? "delegated" : "shared",
    connectionId: step.connectionId, grantId: step.grantId };
}

/** STUDIO-0203: the chain's accounts that belong to a person. Read from the account itself, never from what a screen sent. */
async function personalGrants(db: Db, companyId: string, chain: Pick<AiFallbackChain, "steps">): Promise<Map<string, string | null>> {
  const ids = [...new Set(chain.steps.flatMap(step => step.grantId ? [step.grantId] : []))];
  if (!ids.length) return new Map();
  const rows = await db.select({ id: connectionGrants.id, connectionId: connectionGrants.connectionId, owner: connectionGrants.subjectUserId }).from(connectionGrants)
    .where(and(eq(connectionGrants.companyId, companyId), inArray(connectionGrants.id, ids), eq(connectionGrants.kind, "user")));
  return new Map(rows.map(row => [`${row.connectionId}:${row.id}`, row.owner]));
}

/**
 * STUDIO-0203: which of these accounts, one per step, are a person's own, the
 * role's own sign-in included. The activity is read by the whole company: such
 * an account's name, usage and return stay out of it.
 */
async function personalAccounts(db: Db, companyId: string, accounts: ReadonlyArray<StepAccount | null | undefined>): Promise<boolean[]> {
  const personal = await personalGrants(db, companyId, { steps: accounts.flatMap(account => account ? [{ engine: "codex" as const, ...account }] : []) });
  return accounts.map(account => account ? personal.has(`${account.connectionId}:${account.grantId}`) : false);
}

/**
 * The account a step's record is about. The one the step names comes first: a
 * plan made for another person holds none there, and that step is still a
 * person's own.
 */
function writtenAccount(plan: AiFallbackPlan, index: number): StepAccount | null {
  const step = plan.chain.steps[index];
  return step?.connectionId && step.grantId
    ? { connectionId: step.connectionId, grantId: step.grantId } : plan.accounts[index] ?? null;
}

/** The accounts among these limits that were revoked or removed: what stopped there holds nobody any more. */
async function endedGrants(db: Db, companyId: string, limits: ConnectionLimit[]): Promise<Set<string>> {
  const ids = [...new Set(limits.flatMap(limit => limit.grantId ? [limit.grantId] : []))];
  if (!ids.length) return new Set();
  const rows = await db.select({ id: connectionGrants.id }).from(connectionGrants)
    .where(and(eq(connectionGrants.companyId, companyId), inArray(sql<string>`${connectionGrants.id}::text`, ids), ne(connectionGrants.status, "active")));
  return new Set(rows.map(row => row.id));
}

function onAccount(limit: ConnectionLimit, account: StepAccount) {
  return limit.connectionId === account.connectionId && (limit.grantId === null || limit.grantId === account.grantId);
}

/**
 * STUDIO-0201, the last step only: credits added after the step stopped open it
 * again, when a later read shows the full account may continue on them. A step
 * that stops again although it reads so is tried again less and less often.
 */
function creditsReopen(read: AccountUsageRead | null, model: string, now: Date, hits: ConnectionLimit[]): boolean {
  if (!read || !hits.length || accountUsageState(read, model, now).state !== "paid_credits") return false;
  const stops = hits.map(hit => hit.observedAt.getTime()).sort((a, b) => a - b);
  const attempts = stops.filter((at, index) => index === 0 || at - stops[index - 1]! > SAME_STOP_MS).length;
  const wait = attempts < 2 ? 0 : Math.min(CREDITS_RETRY_MS * 2 ** (attempts - 2), CREDITS_RETRY_MAX_MS);
  return Date.parse(read.checkedAt) > stops.at(-1)! + wait;
}

function latestReset(hits: ConnectionLimit[]): Date | null {
  return hits.length ? new Date(Math.max(...hits.map(hit => hit.resetAt.getTime()))) : null;
}

/**
 * `readUsage: false` judges with the cached reads only, for callers inside a
 * transaction or a retry schedule; the dispatch of a run reads. `"last_known"`
 * reads nothing either, and takes the last read of each account whatever its
 * age (STUDIO-0204, for work that is held).
 * `responsibleUserId` is the person the run is for: their default account is
 * the one a step on the role's own sign-in uses.
 */
export async function planAiFallback(db: Db, agent: Agent, now: Date,
  options: { readUsage?: boolean | "last_known"; responsibleUserId?: string | null } = {}): Promise<AiFallbackPlan | null> {
  const chain = readAiFallbackChain(agent);
  if (!chain) return null;
  const current = currentStep(agent, chain);
  // Settings changed by hand outside the chain: the chain stays out of the way.
  // STUDIO-0145: not a chain just saved; its highest usable step applies before the next run.
  if (current < 0 && !chain.pendingApply) return null;
  const ownSettingsCurrent = chain.pendingApply ? chain.pendingApply === "current" : !stepOverrides(chain.steps[current]);
  const claudeConnections = chain.steps.flatMap(step => step.engine === "claude" ? [step.connectionId] : []);
  const [limits, claude, codex, runUsage, userId, personal] = await Promise.all([
    activeConnectionLimits(db, { companyId: agent.companyId, agentId: agent.id, now }),
    engineSource(db, agent, chain, "claude", !ownSettingsCurrent),
    chain.steps.some(step => step.engine === "codex") ? engineSource(db, agent, chain, "codex", !ownSettingsCurrent) : Promise.resolve(null),
    // STUDIO-0144: missing run evidence must not stop the chain; it then behaves as before.
    connectionRunUsage(db, { companyId: agent.companyId, connectionIds: claudeConnections, now })
      .catch((err: unknown): ConnectionRunUsageLookup => {
        logger.warn({ err, agentId: agent.id }, "AI fallback run usage unavailable");
        return { of: () => null };
      }),
    personOf(db, agent, options.responsibleUserId),
    personalGrants(db, agent.companyId, chain),
  ]);
  const last = chain.steps.length - 1;
  const sourceOf = (step: AiFallbackStep) => step.engine === "claude" ? claude : codex;
  const modelOf = (step: AiFallbackStep) => String(step.model ?? sourceOf(step)?.adapterConfig.model ?? "").toLowerCase();
  // STUDIO-0204: the account each step would run on. Steps on the same account share one answer.
  const bindings = chain.steps.map((step) => {
    const source = sourceOf(step);
    if (!source) return null;
    return step.connectionId ? namedBinding(step, personal.has(`${step.connectionId}:${step.grantId}`)) : ownCodexConnection(source.aiConnection, chain);
  });
  const selections = new Map<string, ReturnType<typeof accountOfBinding>>();
  const selected = await Promise.all(chain.steps.map((step, index) => {
    const binding = bindings[index];
    if (!binding) return { account: null, usable: false };
    const key = `${step.engine}:${step.connectionId ?? "own"}:${step.grantId ?? ""}:${modelOf(step)}`;
    let selection = selections.get(key);
    if (!selection) selections.set(key, selection = accountOfBinding(db, agent, userId, step.engine, modelOf(step) || undefined, binding));
    return selection;
  }));
  const accounts = selected.map(({ account }) => account);
  // Whose account the role's own sign-in means cannot be told: what stopped on a removed account holds nobody.
  const ownUnknown = chain.steps.some((step, index) => !step.connectionId && selected[index]!.usable && !accounts[index]);
  const ended = ownUnknown ? await endedGrants(db, agent.companyId, limits) : new Set<string>();
  // STUDIO-0142: one read per account, shared by every agent, before the steps are judged.
  // STUDIO-0145: a Codex step is read the same way; STUDIO-0204: the account of the role's own sign-in too.
  const reads = new Map<string, AccountUsageRead | null>();
  await Promise.all(accounts.map(async (named) => {
    if (!named) return;
    const key = `${named.connectionId}:${named.grantId}`;
    if (reads.has(key)) return;
    reads.set(key, null);
    const account = { companyId: agent.companyId, ...named };
    reads.set(key, options.readUsage === false ? cachedAccountUsage(account, { fresh: true })
      : options.readUsage === "last_known" ? lastKnownAccountUsage(account, now)
      : await readAccountUsageForPlan(db, account));
  }));
  const usage = accounts.map((account, index) => {
    if (!account) return null;
    const read = reads.get(`${account.connectionId}:${account.grantId}`) ?? null;
    if (read?.status === "ok") return read;
    // STUDIO-0204: no usable read now. A step known to be full stays full until its return, for held work and at a start alike.
    const step = chain.steps[index]!, model = modelOf(step);
    const before = lastFullAccountUsage({ companyId: agent.companyId, ...account }, now);
    const full = judgeAccountUsage(before, model, now);
    if (!before || full?.state !== "full") return read;
    // Unless a later run on included usage found the account open. A model's own full window needs a run of that model.
    const run = step.engine === "claude" ? runUsage.of(step.connectionId, model) : null;
    const accountOnly = full.windows.every(limit => limit.usedPercent! < 100 || limit.id === "five_hour" || limit.id === "seven_day");
    const reopened = run?.state === "included" && (run.sameModel || accountOnly) && run.observedAt.getTime() > Date.parse(before.checkedAt);
    return reopened ? read : before;
  });
  const usageState = chain.steps.map((step, index) => {
    if (!accounts[index]) return null;
    const run = step.engine === "claude" ? runUsage.of(step.connectionId, modelOf(step)) : null;
    return stepUsage(usage[index] ?? null, modelOf(step), now, run);
  });
  const sharedCodex = codexAccounts(chain);
  const blockedUntil = chain.steps.map((step, index): Date | null | "unavailable" => {
    const model = modelOf(step);
    if (!selected[index]!.usable) return "unavailable";
    if (step.engine === "codex") {
      const ownAccount = step.connectionId ? null : accounts[index];
      // A shared account's own stopped runs. For the role's own sign-in, the runs on the account it means now;
      // when that account cannot be told, its runs on any other OpenAI account still connected.
      let hits = limits.filter(limit => limit.provider === "openai"
        && (step.connectionId ? limit.connectionId === step.connectionId
          : ownAccount ? onAccount(limit, ownAccount)
          : !(limit.connectionId && sharedCodex.has(limit.connectionId)) && !(limit.grantId && ended.has(limit.grantId)))
        && (limit.scope.scope === "account" || model === "" || model.includes(limit.scope.model)));
      const judged = judgeAccountUsage(usage[index] ?? null, model, now);
      if (judged?.state === "full" && index !== last) return judged.until;
      if (judged?.state === "free") {
        const checkedAt = Date.parse(usage[index]!.checkedAt);
        hits = hits.filter(hit => !(hit.observedAt.getTime() <= checkedAt));
      }
      if (index === last && creditsReopen(usage[index] ?? null, model, now, hits)) return null;
      return latestReset(hits);
    }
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
    const run = judged ? null : runUsage.of(step.connectionId, model);
    if (run?.state === "included") {
      // A later run on included usage: the account's older failures no longer count; a model's failure still does,
      // unless that run was of the same model.
      hits = hits.filter(hit => (hit.scope.scope === "model" && !run.sameModel) || hit.observedAt.getTime() >= run.observedAt.getTime());
    }
    if (index === last && creditsReopen(usage[index] ?? null, model, now, hits)) return null;
    const resets = hits.map(hit => hit.resetAt.getTime());
    // Included usage spent (paid credits in use, or the limit reached): the step is left until it comes back. Never the last step.
    if (run && run.state !== "included" && run.until && index !== last) resets.push(run.until.getTime());
    return resets.length ? new Date(Math.max(...resets)) : null;
  });
  const target = blockedUntil.findIndex(value => value === null);
  return { chain, current, target: target >= 0 ? target : null, blockedUntil, sources: { claude, codex }, limits, usage, usageState, accounts, bindings, ownSettingsCurrent };
}

export type AiFallbackUsageStep = {
  index: number;
  engine: "claude" | "codex";
  /** Null for a Codex step on the role's own sign-in. */
  connectionId: string | null;
  grantId: string | null;
  last: boolean;
  /** False for a Codex step on the role's own sign-in: its usage cannot be read. */
  readable: boolean;
  /** STUDIO-0203: the role's own sign-in is one account set on the role, whoever a run is for. */
  ownNamed?: boolean;
  read: null | {
    status: AccountUsageRead["status"];
    errorCode: string | null;
    checkedAt: string;
    state: "full" | "free" | null;
    /** Included usage, paid credits, no credits or unknown for the role's model on that account. */
    usageState: AiFallbackUsageState;
    windows: Array<{ id: string; label: string; usedPercent: number | null; resetsAt: string | null }>;
  };
};

/**
 * STUDIO-0142: what the last read of each step's account said, for the chain's
 * settings. Only the cache is consulted: showing the chain reads nothing.
 */
export function describeAiFallbackUsage(agent: Pick<Agent, "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig">, now: Date,
  viewer: { ownAccount?: StepAccount | null; hidden?: ReadonlySet<string> } = {}): AiFallbackUsageStep[] {
  const chain = readAiFallbackChain(agent);
  if (!chain) return [];
  const current = currentStep(agent, chain);
  const ownSettingsCurrent = chain.pendingApply ? chain.pendingApply === "current" : !stepOverrides(chain.steps[current]);
  const ownModel = (engine: "claude" | "codex") => {
    const adapterType = engine === "claude" ? "claude_local" : "codex_local";
    return agent.adapterType === adapterType && ownSettingsCurrent
      ? record(agent.adapterConfig).model : record(record(chain.saved?.[engine]).adapterConfig).model;
  };
  const last = chain.steps.length - 1;
  return chain.steps.map((step, index): AiFallbackUsageStep => {
    const named = readableAccount(step);
    const account = named ?? viewer.ownAccount ?? null;
    const base = { index, engine: step.engine, connectionId: named?.connectionId ?? null, grantId: named?.grantId ?? null, last: index === last };
    if (!account || viewer.hidden?.has(`${account.connectionId}:${account.grantId}`)) return { ...base, readable: false, read: null };
    const read = cachedAccountUsage({ companyId: agent.companyId, ...account });
    if (!read) return { ...base, readable: true, read: null };
    const model = String(step.model ?? ownModel(step.engine) ?? "");
    const judged = judgeAccountUsage(read, model, now);
    return { ...base, readable: true, read: {
      status: read.status, errorCode: read.errorCode, checkedAt: read.checkedAt, state: judged?.state ?? null,
      usageState: accountUsageState(read, model, now).state,
      windows: (judged?.windows ?? []).map(limit => ({ id: limit.id, label: limit.label, usedPercent: limit.usedPercent, resetsAt: limit.resetsAt })),
    } };
  });
}

/**
 * STUDIO-0203: the same view for one person. The role's own sign-in shows the
 * account it means for them; another person's account shows no usage.
 */
export async function describeAiFallbackUsageFor(db: Db, agent: ChainAgent, viewerId: string | null, now: Date): Promise<AiFallbackUsageStep[]> {
  const chain = readAiFallbackChain(agent);
  if (!chain) return [];
  const personal = await personalGrants(db, agent.companyId, chain);
  const hidden = new Set([...personal].flatMap(([key, owner]) => owner === viewerId ? [] : [key]));
  let ownAccount: StepAccount | null = null, ownNamed = false;
  if (chain.steps.some(step => step.engine === "codex" && !step.connectionId)) {
    // The settings the plan of a run takes for this step.
    const ownSettingsCurrent = chain.pendingApply ? chain.pendingApply === "current" : !stepOverrides(chain.steps[currentStep(agent, chain)]);
    const source = await engineSource(db, agent, chain, "codex", !ownSettingsCurrent);
    const binding = ownCodexConnection(source?.aiConnection ?? null, chain);
    // Only the sign-in of the person who looks: a role bound to one account by name is not theirs to see here.
    if (viewerId && binding.mode === "responsible_user") ownAccount = (await accountOfBinding(db, agent, viewerId, "codex", undefined, binding)).account;
    ownNamed = typeof binding.connectionId === "string";
  }
  return describeAiFallbackUsage(agent, now, { ownAccount, hidden })
    .map(step => step.engine === "codex" && !step.connectionId ? { ...step, ownNamed } : step);
}

/**
 * STUDIO-0203: the one check of a chain a person or an agent sends. Each account
 * must be a subscription they may use, shared or their own, and open to this
 * role. An account already on the chain that they cannot see, such as another
 * person's, stays as it is. `personalAdded`: a person's own account the stored
 * chain did not have.
 */
export async function checkAiFallbackChain(db: Db, input: {
  companyId: string; agentId: string; userId: string | null; value: unknown; stored?: unknown;
}): Promise<{ chain: Pick<AiFallbackChain, "enabled" | "steps">; personalAdded: StepAccount[] }> {
  const parsed = aiFallbackChainSchema.safeParse(input.value);
  if (!parsed.success) {
    const first = parsed.error.issues[0]?.message;
    throw unprocessable(first && first !== "Required" ? `Invalid AI chain: ${first}` : "Invalid AI chain", { issues: parsed.error.issues });
  }
  const { enabled, steps } = parsed.data;
  const keyOf = (step: AiFallbackStep) => `${step.engine}:${step.connectionId}:${step.grantId}`;
  const before = aiFallbackChainSchema.safeParse(input.stored);
  const kept = new Set(before.success ? before.data.steps.map(keyOf) : []);
  const visible = steps.some(step => step.connectionId)
    ? await aiConnectionService(db).list(input.companyId, input.userId ?? "", input.agentId) : [];
  const personalAdded: StepAccount[] = [];
  steps.forEach((step, index) => {
    if (!step.connectionId || !step.grantId) return;
    const [provider, kind, aKind] = step.engine === "claude" ? ["anthropic", "Claude account", "a Claude subscription"]
      : ["openai", "OpenAI subscription", "an OpenAI subscription"];
    const account = visible.find(entry => entry.id === step.connectionId && entry.grantId === step.grantId);
    if (!account && kept.has(keyOf(step))) return;
    if (!account || account.provider !== provider || account.method !== "subscription") {
      throw unprocessable(`Step ${index + 1}: choose ${aKind} that you may use in this company`);
    }
    if (account.agentPermitted === false) {
      throw unprocessable(`Step ${index + 1}: the ${kind} "${account.name}" is not permitted for this agent`);
    }
    if (account.ownership === "personal" && !kept.has(keyOf(step))) personalAdded.push({ connectionId: step.connectionId, grantId: step.grantId });
  });
  // The role's settings are read by the whole company: a person's own account is kept there without its name.
  const personal = await personalGrants(db, input.companyId, { steps });
  const nameless = steps.map((step) => {
    if (!step.connectionId || !personal.has(`${step.connectionId}:${step.grantId}`)) return step;
    const { label: _name, ...rest } = step;
    return rest;
  });
  return { chain: { enabled, steps: nameless }, personalAdded };
}

/** STUDIO-0145: the step the agent's settings are on now, or -1; for the agent's chain view. */
export function aiFallbackCurrentStep(agent: Pick<Agent, "adapterType" | "adapterConfig" | "runtimeConfig">): number {
  const chain = readAiFallbackChain(agent);
  return chain ? currentStep(agent, chain) : -1;
}

/**
 * STUDIO-0145: where the role's own settings of its present engine are when a
 * chain is saved: in its settings, unless it is on a step of the chain it had
 * (`previous`) that sets a model, an effort or an account and the chain kept
 * its own settings aside.
 */
export function aiFallbackOwnSettingsAt(agent: Pick<Agent, "adapterType" | "adapterConfig" | "runtimeConfig">, previous: AiFallbackChain | null): "current" | "saved" {
  if (!previous?.enabled) return "current";
  if (previous.pendingApply) return previous.pendingApply;
  const engine = agent.adapterType === "codex_local" ? "codex" : "claude";
  const saved = previous.saved?.[engine];
  if (!saved || Object.keys(saved).length === 0) return "current";
  return stepOverrides(previous.steps[currentStep(agent, previous)]) ? "saved" : "current";
}

export type AiChainNow = {
  engine: "claude" | "codex"; accountName: string | null; model: string | null; effort: string | null;
  paidCredits: boolean; step: number | null;
};

/**
 * STUDIO-0145: for the agents list, what each Claude or Codex role runs on now:
 * engine, account, model and effort, and whether the account is past its
 * included usage on paid credits. Reads the usage cache only: listing reads
 * nothing from a provider. One query for the account names of the whole list.
 * STUDIO-0203: everyone who sees the list reads them, so a role on a person's
 * own account says "Personal account" and nothing more.
 */
export async function describeAiChainNow(
  db: Db, companyId: string, list: Array<Pick<Agent, "id" | "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig">>, now: Date,
): Promise<Map<string, AiChainNow>> {
  const managed = list.filter(agent => agent.adapterType === "claude_local" || agent.adapterType === "codex_local");
  const ids = [...new Set(managed.flatMap((agent) => {
    const id = record(record(agent.runtimeConfig).aiConnection).grantId;
    return typeof id === "string" ? [id] : [];
  }))];
  const accounts = new Map<string, { name: string; kind: string }>();
  if (ids.length) {
    const rows = await db.select({ id: connectionGrants.id, connectionId: toolConnections.id, name: toolConnections.name, kind: connectionGrants.kind }).from(connectionGrants)
      .innerJoin(toolConnections, and(eq(toolConnections.companyId, connectionGrants.companyId), eq(toolConnections.id, connectionGrants.connectionId)))
      .where(and(eq(connectionGrants.companyId, companyId), inArray(connectionGrants.id, ids)));
    for (const row of rows) accounts.set(`${row.connectionId}:${row.id}`, row);
  }
  const result = new Map<string, AiChainNow>();
  for (const agent of managed) {
    const binding = record(record(agent.runtimeConfig).aiConnection);
    const config = record(agent.adapterConfig);
    const connectionId = typeof binding.connectionId === "string" ? binding.connectionId : null;
    const grantId = typeof binding.grantId === "string" ? binding.grantId : null;
    const model = typeof config.model === "string" && config.model ? config.model : null;
    const account = accounts.get(`${connectionId}:${grantId}`);
    const accountName = connectionId ? account?.kind === "user" ? "Personal account" : publicAccountName(account)
      : binding.mode === "responsible_user" ? "Own sign-in" : null;
    let paidCredits = false;
    if (connectionId && grantId) {
      const read = cachedAccountUsage({ companyId: agent.companyId, connectionId, grantId });
      paidCredits = accountUsageState(read, model ?? "", now).state === "paid_credits";
    }
    const chain = readAiFallbackChain(agent);
    const step = chain ? currentStep(agent, chain) : -1;
    result.set(agent.id, {
      engine: agent.adapterType === "codex_local" ? "codex" : "claude",
      accountName, model, effort: agentEffort(agent.adapterType, config) ?? null, paidCredits, step: step >= 0 ? step + 1 : null,
    });
  }
  return result;
}

/**
 * STUDIO-0145, on a save of the agent: settles the mark of a chain still to
 * apply. A chain whose steps or switch changed is marked, so its highest usable
 * step becomes what the role runs on, at once with no live run or before the
 * next run. A chain left as it was keeps its mark, unless the role's engine,
 * model, effort or account were changed by hand in this save: the chain then
 * stays out of the way, as it always did for settings that match none of its
 * steps. Other settings (such as `env`) are not the chain's: changing them keeps
 * the mark, and when the role's own settings are kept aside they go there too,
 * so the switch does not undo them. Returns the runtime config to save, or
 * `next` unchanged.
 */
export function settleAiChainOnSave(
  existing: Pick<Agent, "adapterType" | "adapterConfig" | "runtimeConfig">,
  nextAdapterType: string,
  nextAdapterConfig: Record<string, unknown>,
  next: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const runtime = next ?? record(existing.runtimeConfig);
  const raw = runtime.aiFallback;
  if (raw === undefined || raw === null) return next;
  const parsed = aiFallbackChainSchema.safeParse(raw);
  if (!parsed.success) return next;
  const storedParsed = aiFallbackChainSchema.safeParse(record(existing.runtimeConfig).aiFallback);
  const stored = storedParsed.success ? storedParsed.data : null;
  const chain = parsed.data;
  // Only what a step sets counts as a hand change: a save that also sends other settings, or an empty key, is not one.
  const byHand = !isDeepStrictEqual(
    chainSettings(nextAdapterType, nextAdapterConfig, runtime.aiConnection),
    chainSettings(existing.adapterType, record(existing.adapterConfig), record(existing.runtimeConfig).aiConnection),
  );
  const changed = !stored || stored.enabled !== chain.enabled || !isDeepStrictEqual(stored.steps, chain.steps);
  let pendingApply: "current" | "saved" | undefined;
  if (!chain.enabled || (nextAdapterType !== "claude_local" && nextAdapterType !== "codex_local")) pendingApply = undefined;
  // Settings set by hand in the same save are the role's own; otherwise they may be a step's.
  else if (changed) pendingApply = byHand ? "current" : aiFallbackOwnSettingsAt(existing, stored);
  else pendingApply = byHand ? undefined : stored?.pendingApply;
  const saved = pendingApply === "saved" ? keepOtherSettings(chain.saved, nextAdapterType, nextAdapterConfig) : chain.saved;
  if (pendingApply === chain.pendingApply && saved === chain.saved) return next;
  const { pendingApply: _previous, saved: _saved, ...rest } = chain;
  return { ...runtime, aiFallback: { ...rest, ...(saved ? { saved } : {}), ...(pendingApply ? { pendingApply } : {}) } };
}

/** STUDIO-0145: what a step sets on the role (engine, model, effort, account); other settings, such as `env`, are not the chain's. */
function chainSettings(adapterType: string, adapterConfig: Record<string, unknown>, aiConnection: unknown) {
  const model = typeof adapterConfig.model === "string" && adapterConfig.model ? adapterConfig.model : null;
  const connection = Object.keys(record(aiConnection)).length > 0 ? aiConnection : null;
  return { adapterType, model, effort: agentEffort(adapterType, adapterConfig) ?? null, aiConnection: connection };
}

const CHAIN_KEYS = ["model", "effort", "modelReasoningEffort", "reasoningEffort"];

/**
 * STUDIO-0145: the role's own settings kept aside take the other settings of
 * this save, with their own model and effort, so the pending switch keeps them.
 */
function keepOtherSettings(saved: AiFallbackChain["saved"], adapterType: string, adapterConfig: Record<string, unknown>): AiFallbackChain["saved"] {
  const engine = adapterType === "codex_local" ? "codex" : "claude";
  const kept = record(saved?.[engine]);
  if (Object.keys(kept).length === 0) return saved;
  const own = record(kept.adapterConfig);
  const merged: Record<string, unknown> = Object.fromEntries(Object.entries(adapterConfig).filter(([key]) => !CHAIN_KEYS.includes(key)));
  for (const key of CHAIN_KEYS) if (own[key] !== undefined) merged[key] = own[key];
  if (isDeepStrictEqual(merged, own)) return saved;
  return { ...saved, [engine]: { ...kept, adapterConfig: merged } };
}

/** The earliest reset among the steps that are out of allowance. */
export function earliestChainReset(plan: AiFallbackPlan): Date | null {
  const resets = plan.blockedUntil.filter((value): value is Date => value instanceof Date).map(value => value.getTime());
  return resets.length ? new Date(Math.min(...resets)) : null;
}

/** The role's own OpenAI binding for a Codex step without an account: never one of the chain's shared accounts. */
function ownCodexConnection(source: Record<string, unknown> | null, chain: AiFallbackChain): Record<string, unknown> {
  const binding = source ?? {};
  const shared = typeof binding.connectionId === "string" && codexAccounts(chain).has(binding.connectionId);
  return Object.keys(binding).length > 0 && binding.provider === "openai" && !shared
    ? binding : { provider: "openai", method: "subscription", mode: "responsible_user" };
}

/** STUDIO-0145: the chain just saved needs no move; it is marked applied. */
async function settlePending(db: Db, agent: Agent) {
  const runtimeConfig = record(agent.runtimeConfig);
  const { pendingApply: _settled, ...chain } = record(runtimeConfig.aiFallback);
  if (_settled === undefined) return;
  await agentService(db).update(agent.id, { runtimeConfig: { ...runtimeConfig, aiFallback: chain } }, {
    expectedConfiguration: {
      adapterType: agent.adapterType, adapterConfig: agent.adapterConfig,
      runtimeConfig: agent.runtimeConfig, defaultEnvironmentId: agent.defaultEnvironmentId,
    },
  }).catch((err: unknown) => logger.warn({ err, agentId: agent.id }, "AI chain could not be marked applied"));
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

/** An account's name where people other than its owner read it: never a personal account's, nor one that looks like an address. */
function publicAccountName(account: { name: string; kind: string } | undefined): string | null {
  return account?.kind === "organization" && !account.name.includes("@") ? account.name : null;
}

/**
 * STUDIO-0204, for the person who looks at held work: the step expected back
 * first, its account by the name the company gave it, and when. Null unless
 * every step is out of allowance. Everyone who can read the task sees it: a
 * person's own account keeps its name to itself, and a name that looks like an
 * address is left out.
 */
export async function aiFallbackLimitBlock(db: Db, agent: Pick<Agent, "companyId">, plan: AiFallbackPlan): Promise<AiLimitBlock | null> {
  if (plan.target !== null) return null;
  const earliest = earliestChainLimit(plan);
  if (!earliest) return null;
  const index = plan.blockedUntil.findIndex(value => value instanceof Date && value.getTime() === earliest.resetAt.getTime());
  const step = plan.chain.steps[index]!;
  const account = plan.accounts[index];
  const [connection] = account ? await db.select({ name: toolConnections.name, kind: connectionGrants.kind }).from(connectionGrants)
    .innerJoin(toolConnections, and(eq(toolConnections.companyId, connectionGrants.companyId), eq(toolConnections.id, connectionGrants.connectionId)))
    .where(and(eq(connectionGrants.companyId, agent.companyId), eq(connectionGrants.id, account.grantId), eq(connectionGrants.connectionId, account.connectionId))).limit(1) : [];
  // The step's label is no way around it: the screen that saves the chain copies the account's name there.
  const name = connection?.kind === "organization" || step.connectionId ? publicAccountName(connection) : "Own sign-in";
  // Reported by a stopped run, or by the read of a full account.
  const reported = earliest.resetReported || (plan.usage[index]?.limits ?? [])
    .some(limit => limit.resetsAt !== null && Date.parse(limit.resetsAt) === earliest.resetAt.getTime());
  return { step: index + 1, engine: step.engine, accountName: name,
    resetAt: earliest.resetAt.toISOString(), resetReported: reported };
}

/**
 * Moves the agent to the target step of its plan. Returns false when the agent
 * changed meanwhile; the caller then lets the next wake plan again. A chain
 * just saved (STUDIO-0145) is applied even when the agent already matches its
 * target step, so the step's model, effort and account are what the role runs on.
 */
export async function applyAiFallbackStep(db: Db, agent: Agent, plan: AiFallbackPlan, input: { runId: string | null; now: Date }): Promise<boolean> {
  const target = plan.target;
  const pending = Boolean(plan.chain.pendingApply);
  if (target === null || (target === plan.current && !pending)) return false;
  const step = plan.chain.steps[target]!;
  const runtimeConfig = { ...record(agent.runtimeConfig) };
  const leaving = agent.adapterType === "claude_local" ? "claude" : "codex";
  const saved = { ...(plan.chain.saved ?? {}) };
  let adapterType = agent.adapterType;
  let adapterConfig: Record<string, unknown> | undefined;
  if (step.engine === "claude") {
    // The agent's own Claude settings; a step's model and effort replace the agent's own.
    adapterConfig = { ...plan.sources.claude!.adapterConfig };
    if (step.model) adapterConfig.model = step.model;
    if (step.effort) adapterConfig.effort = step.effort;
    runtimeConfig.aiConnection = plan.bindings[target]!;
    adapterType = "claude_local";
  } else {
    const source = plan.sources.codex!;
    adapterConfig = { ...source.adapterConfig };
    if (step.model) adapterConfig.model = step.model;
    if (step.effort) { adapterConfig.modelReasoningEffort = step.effort; delete adapterConfig.reasoningEffort; }
    runtimeConfig.aiConnection = plan.bindings[target]!;
    adapterType = "codex_local";
  }
  // Keep exactly what the agent ran on the engine it leaves, when those are its own settings (not a step's).
  if (plan.ownSettingsCurrent) {
    saved[leaving] = { adapterConfig: record(agent.adapterConfig), aiConnection: record(record(agent.runtimeConfig).aiConnection) };
  }
  // STUDIO-0203: reached from an older revision, the engine's own settings are kept from now on: while the role runs on
  // a step's account, nothing else tells them from that account.
  const reached = plan.sources[step.engine]!;
  if (reached.origin === "revision" && !Object.keys(record(saved[step.engine])).length) {
    saved[step.engine] = { adapterConfig: reached.adapterConfig, aiConnection: record(reached.aiConnection) };
  }
  // Compared by value: a stored config comes back with its keys in another order.
  const unchanged = adapterType === agent.adapterType && isDeepStrictEqual(adapterConfig, record(agent.adapterConfig))
    && isDeepStrictEqual(runtimeConfig.aiConnection, record(agent.runtimeConfig).aiConnection);
  if (unchanged) {
    // Two steps resolve to the same settings, or the chain just saved is already what the agent runs on: nothing to move.
    if (pending) await settlePending(db, agent);
    return false;
  }
  const { pendingApply: _applied, ...chainState } = record(runtimeConfig.aiFallback);
  runtimeConfig.aiFallback = { ...chainState, saved };
  const patch: Record<string, unknown> = { runtimeConfig };
  if (adapterType !== agent.adapterType) patch.adapterType = adapterType;
  if (adapterConfig && !isDeepStrictEqual(adapterConfig, record(agent.adapterConfig))) patch.adapterConfig = adapterConfig;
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
  const [fromPersonal, toPersonal] = await personalAccounts(db, agent.companyId, [writtenAccount(plan, plan.current), writtenAccount(plan, target)]);
  await logActivity(db, {
    companyId: agent.companyId, actorType: "system", actorId: "system", action: "agent.updated",
    entityType: "agent", entityId: agent.id, agentId: agent.id, runId: input.runId,
    details: {
      aiFallback: {
        // "apply": the chain just saved put the role on its step; "switch" down, "return" up.
        kind: pending ? "apply" : target > plan.current ? "switch" : "return",
        agentName: agent.name,
        fromStep: plan.current + 1, toStep: target + 1,
        from: describeStep(from, plan.current, fromPersonal), to: describeStep(step, target, toPersonal),
        fromResetAt: blocked instanceof Date && !fromPersonal ? blocked.toISOString() : null,
        // Arriving on the last step with included usage is silent: only paid credits are reported, by their own activity.
        lastStep: target === plan.chain.steps.length - 1,
        usageState: toPersonal ? null : plan.usageState[target] ?? null,
        recordedAt: input.now.toISOString(),
      },
    },
  }).catch((err: unknown) => logger.warn({ err, agentId: agent.id }, "failed to record the AI fallback step"));
  return true;
}

/**
 * STUDIO-0145: a chain just saved, applied at once when the agent has no live
 * run (the save itself, between two runs). With a live run nothing changes
 * here: the chain stays marked and its step applies before the next run
 * starts, in the dispatch gate. Usage is judged on cached reads only, so a
 * save never waits on a provider; the dispatch reads again and moves down if
 * the step is full. Returns true when the agent's settings changed.
 */
export async function applyAiFallbackOnSave(db: Db, agentId: string, now: Date): Promise<boolean> {
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (!agent) return false;
  const chain = readAiFallbackChain(agent);
  if (!chain?.pendingApply) return false;
  const [live] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, agent.companyId), eq(heartbeatRuns.agentId, agent.id), eq(heartbeatRuns.status, "running")))
    .limit(1);
  if (live) return false;
  const plan = await planAiFallback(db, agent, now, { readUsage: false });
  if (!plan || plan.target === null) return false;
  return applyAiFallbackStep(db, agent, plan, { runId: null, now });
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
  const [personal] = await personalAccounts(db, agent.companyId, [writtenAccount(plan, plan.current)]);
  await logActivity(db, {
    companyId: agent.companyId, actorType: "system", actorId: "system", action: "agent.updated",
    entityType: "agent", entityId: agent.id, agentId: agent.id, runId: input.runId,
    details: {
      aiFallback: {
        kind: "chain_full", agentName: agent.name, fromStep: plan.current + 1,
        from: describeStep(plan.chain.steps[plan.current], plan.current, personal), resetAt, recordedAt: input.now.toISOString(),
      },
    },
  }).catch((err: unknown) => logger.warn({ err, agentId: agent.id }, "failed to record the full AI fallback chain"));
}

export type AiFallbackPaidCreditsKind = "paid_credits" | "paid_credits_unknown" | "paid_credits_end";
const EPISODE_BOUNDARIES = new Set(["switch", "return", "apply", "paid_credits_end"]);
const paidCreditsQueue = new Map<string, Promise<unknown>>();

/**
 * The owner's rule of 4 Dec 2026, for an agent on the last step of its chain
 * (a Claude account, or a shared OpenAI subscription, that may continue on paid credits). One `paid_credits`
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
  // A Claude account, or (STUDIO-0145) a Codex step on a shared OpenAI subscription: both are read.
  if (plan.current !== last || !step || !usage) return null;
  if (usage.state === "no_credits") return null;
  // STUDIO-0144: a state told by a run is reported by the run itself (paid_credits_run), never twice.
  if (usage.source === "run") return null;
  const rows = await db.select({ details: activityLog.details }).from(activityLog).where(and(
    eq(activityLog.companyId, agent.companyId), eq(activityLog.entityId, agent.id), eq(activityLog.action, "agent.updated"),
    gte(activityLog.createdAt, new Date(input.now.getTime() - EPISODE_WINDOW_MS)),
    sql`${activityLog.details} -> 'aiFallback' ->> 'kind' in ('switch', 'return', 'apply', 'paid_credits', 'paid_credits_unknown', 'paid_credits_end')`,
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
  const [personal] = await personalAccounts(db, agent.companyId, [writtenAccount(plan, last)]);
  await logActivity(db, {
    companyId: agent.companyId, actorType: "system", actorId: "system", action: "agent.updated",
    entityType: "agent", entityId: agent.id, agentId: agent.id, runId: input.runId,
    details: {
      aiFallback: {
        kind, agentName: agent.name, step: last + 1, stepLabel: describeStep(step, last, personal), lastStep: true,
        usageState: personal ? null : usage.state, model: String(step.model ?? plan.sources[step.engine]?.adapterConfig.model ?? "") || null,
        includedAgainAt: personal ? null : usage.until, checkedAt: personal ? null : usage.checkedAt, errorCode: personal ? null : usage.errorCode,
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
  // The account's name as the company gave it, never its id or address, nor the name of a person's own account.
  const grantId = record(record(run.contextSnapshot).aiConnection).grantId;
  const grants = connectionId
    ? await db.select({ id: connectionGrants.id, name: toolConnections.name, kind: connectionGrants.kind }).from(toolConnections)
      .leftJoin(connectionGrants, and(eq(connectionGrants.companyId, toolConnections.companyId), eq(connectionGrants.connectionId, toolConnections.id)))
      .where(and(eq(toolConnections.companyId, agent.companyId), eq(toolConnections.id, connectionId)))
    : [];
  const used = grants.find(row => row.id === grantId);
  const personal = used ? used.kind === "user" : grants.some(row => row.kind === "user");
  const connectionName = personal ? "Personal account" : publicAccountName(grants[0] && { name: grants[0].name, kind: "organization" });
  await logActivity(db, {
    companyId: agent.companyId, actorType: "system", actorId: "system", action: "agent.updated",
    entityType: "agent", entityId: agent.id, agentId: agent.id, runId: run.id,
    details: {
      aiFallback: {
        // The fields of the usage-read paid_credits record, plus what only a run can tell.
        kind: "paid_credits_run", step: step ? index + 1 : null,
        model: String((step?.engine === "claude" ? step.model : undefined) ?? record(agent.adapterConfig).model ?? "") || null,
        lastStep: step ? index === chain!.steps.length - 1 : null, agentName: agent.name,
        checkedAt: personal ? null : observedAt.toISOString(), errorCode: null, stepLabel: step ? describeStep(step, index, personal) : null,
        recordedAt: now.toISOString(), usageState: personal ? null : rateLimit.isUsingOverage === true ? "paid_credits" : "included",
        includedAgainAt: personal ? null : rateLimit.resetsAt,
        runId: run.id, connectionName, usingPaidCreditsAtEnd: personal ? null : rateLimit.isUsingOverage === true,
        rateLimitType: personal ? null : rateLimit.rateLimitType, overageStatus: personal ? null : rateLimit.overageStatus,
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

export type AiFallbackRetryDecision = { kind: "move"; from: number } | { kind: "full"; resetAt: Date; block: AiLimitBlock | null } | null;

/**
 * How the retry of a run stopped on a usage limit is scheduled for an agent
 * with a chain: at once when another step is usable; at the earliest reset of
 * the chain when every step is out of allowance, with one chain_full alert.
 */
export async function aiFallbackRetryDecision(db: Db, agent: Agent, input: { runId: string; responsibleUserId?: string | null; now: Date }): Promise<AiFallbackRetryDecision> {
  const plan = await planAiFallback(db, agent, input.now, { readUsage: false, responsibleUserId: input.responsibleUserId });
  if (!plan) return null;
  if (plan.target !== null) return plan.target !== plan.current ? { kind: "move", from: plan.current } : null;
  const resetAt = earliestChainReset(plan);
  if (!resetAt) return null;
  await recordAiFallbackChainFull(db, agent, plan, { runId: input.runId, resetAt, now: input.now });
  return { kind: "full", resetAt, block: await aiFallbackLimitBlock(db, agent, plan) };
}
