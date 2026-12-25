import type { UsageSummary } from "@paperclipai/adapter-utils";
import {
  asString,
  asNumber,
  asBoolean,
  parseObject,
  parseJson,
  MAX_CAPTURE_BYTES,
} from "@paperclipai/adapter-utils/server-utils";

// The login-prompt markers. The Claude CLI prints these words when it asks the
// user to log in. The detector matches them only against the run's own error
// surface (STUDIO-0064, see detectClaudeLoginRequired): never against text a
// tool or the model produced.
const CLAUDE_LOGIN_PROMPT_RE =
  /(?:not\s+logged\s+in|please\s+log\s+in|please\s+run\s+(?:`?claude\s+login`?|\/login)|login\s+required|requires\s+login|unauthorized|authentication\s+required|invalid\s+api\s+key[\s\S]{0,120}(?:\/login|claude\s+login|log\s+in))/i;

// The token-failure markers. An assistant or model event can print these same
// words as ordinary prose, so the detector matches them only against the parsed
// terminal result fields of a failed run. See detectClaudeLoginRequired.
const CLAUDE_AUTH_TOKEN_FAILURE_RE =
  /(?:authentication[_\s-](?:failed|error)|failed\s+to\s+authenticate|invalid\s+bearer\s+token|(?:invalid|expired|revoked)[\s\S]{0,40}(?:bearer|oauth|access)\s+token|(?:bearer|oauth|access)\s+token[\s\S]{0,40}(?:is\s+)?(?:invalid|expired|revoked))/i;
const URL_RE = /(https?:\/\/[^\s'"`<>()[\]{};,!?]+[^\s'"`<>()[\]{};,!.?:]+)/gi;

const CLAUDE_TRANSIENT_UPSTREAM_RE =
  /(?:rate[-\s]?limit(?:ed)?|rate_limit_error|too\s+many\s+requests|\b429\b|overloaded(?:_error)?|server\s+overloaded|service\s+unavailable|\b503\b|\b529\b|high\s+demand|try\s+again\s+later|temporarily\s+unavailable|throttl(?:ed|ing)|throttlingexception|servicequotaexceededexception|out\s+of\s+extra\s+usage|extra\s+usage\b|claude\s+usage\s+limit\s+reached|5[-\s]?hour\s+limit\s+reached|weekly\s+limit\s+reached|usage\s+limit\s+reached|usage\s+cap\s+reached)/i;
// STUDIO-0201: "You've hit your org's monthly spend limit" is a usage limit too, never a passing error.
const CLAUDE_PROVIDER_QUOTA_RE =
  /(?:you(?:'|’)ve\s+hit\s+your\s+(?:org(?:anization)?(?:'|’)s\s+)?(?:[\w-]+\s+){0,2}limit|session\s+limit\s+(?:reached|exceeded)|out\s+of\s+extra\s+usage|extra\s+usage\b|claude\s+usage\s+limit\s+reached|5[-\s]?hour\s+limit\s+reached|weekly\s+limit\s+reached|usage\s+limit\s+reached|usage\s+cap\s+reached|servicequotaexceededexception)/i;
const CLAUDE_MODEL_NOT_FOUND_RE =
  /(?:\b404\b[\s\S]{0,120})?(?:model[\s_-]*(?:not[\s_-]*found|does not exist|unknown|invalid)|unknown[\s_-]*model)/i;
const CLAUDE_EXTRA_USAGE_RESET_RE =
  /(?:you(?:'|’)ve\s+hit\s+your\s+(?:org(?:anization)?(?:'|’)s\s+)?(?:[\w-]+\s+){0,2}limit|session\s+limit\s+(?:reached|exceeded)|out\s+of\s+extra\s+usage|extra\s+usage|usage\s+limit\s+reached|usage\s+cap\s+reached|5[-\s]?hour\s+limit\s+reached|weekly\s+limit\s+reached|claude\s+usage\s+limit\s+reached)[\s\S]{0,120}?\bresets?\s+(?:at\s+)?([^\n()]+?)(?:\s*\(([^)]+)\))?(?:[.!]|\n|$)/i;

/**
 * Sum the per-model usage ledger from a Claude CLI result event. The result
 * event's top-level `usage` reflects only the main-loop message chain, so it
 * undercounts output tokens whenever subagents or sidechains ran; `modelUsage`
 * is the CLI's authoritative per-model accounting (it is what backs /cost).
 * Cache-creation tokens are billed prompt tokens, so they count as input.
 */
export function claudeModelUsageTotals(modelUsage: unknown): UsageSummary | null {
  const byModel = parseObject(modelUsage);
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let sawEntry = false;
  for (const value of Object.values(byModel)) {
    const entry = parseObject(value);
    if (Object.keys(entry).length === 0) continue;
    sawEntry = true;
    inputTokens += asNumber(entry.inputTokens, 0) + asNumber(entry.cacheCreationInputTokens, 0);
    outputTokens += asNumber(entry.outputTokens, 0);
    cachedInputTokens += asNumber(entry.cacheReadInputTokens, 0);
  }
  if (!sawEntry) return null;
  return { inputTokens, outputTokens, cachedInputTokens };
}

export function claudeModelReceipts(modelUsage: unknown) {
  const entries = Object.entries(parseObject(modelUsage));
  if (!entries.length) return undefined;
  const receipts = entries.map(([model, raw]) => {
    const entry = parseObject(raw);
    const usage = claudeModelUsageTotals({ [model]: entry });
    const costUsd = entry.costUSD;
    return usage && typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 ? { model, usage, costUsd } : null;
  });
  return receipts.every((part) => part !== null) ? receipts : undefined;
}

/**
 * Cumulative totals a Claude CLI session had reported when a run ended.
 * `modelUsage` and `total_cost_usd` on a `result` event are cumulative for the
 * whole process and, with `--resume`, for the whole resumed session; `usage`
 * covers that one message. Persisted in the session params so the next run of
 * the same session can report only its own share.
 */
export type ClaudeSessionTotals = {
  sessionId: string;
  modelUsage: Record<string, Record<string, number>>;
  totalCostUsd: number | null;
};

const CUMULATIVE_MODEL_USAGE_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "webSearchRequests",
  "costUSD",
] as const;

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Totals to persist after a run, from its last `result` event. */
export function claudeSessionTotals(sessionId: string | null, resultJson: Record<string, unknown> | null): ClaudeSessionTotals | null {
  if (!sessionId || !resultJson) return null;
  const modelUsage: Record<string, Record<string, number>> = {};
  for (const [model, raw] of Object.entries(parseObject(resultJson.modelUsage))) {
    const entry = parseObject(raw);
    const counters: Record<string, number> = {};
    for (const field of CUMULATIVE_MODEL_USAGE_FIELDS) {
      const value = finiteNonNegative(entry[field]);
      if (value !== null) counters[field] = value;
    }
    if (Object.keys(counters).length > 0) modelUsage[model] = counters;
  }
  const totalCostUsd = finiteNonNegative(resultJson.total_cost_usd);
  if (Object.keys(modelUsage).length === 0 && totalCostUsd === null) return null;
  return { sessionId, modelUsage, totalCostUsd };
}

/** Read persisted totals; only totals of the session being resumed apply. */
export function readClaudeSessionTotals(value: unknown, resumedSessionId: string | null): ClaudeSessionTotals | null {
  if (!resumedSessionId) return null;
  const raw = parseObject(value);
  if (asString(raw.sessionId, "") !== resumedSessionId) return null;
  const totals = claudeSessionTotals(resumedSessionId, {
    modelUsage: raw.modelUsage,
    total_cost_usd: raw.totalCostUsd,
  });
  return totals;
}

/**
 * This invocation's share of a cumulative `modelUsage`. Any counter below the
 * baseline means the baseline does not describe this session (for example a
 * reset); the cumulative ledger is then reported unchanged rather than guessed.
 */
export function claudeInvocationModelUsage(modelUsage: unknown, baseline: ClaudeSessionTotals | null): Record<string, unknown> {
  const current = parseObject(modelUsage);
  if (!baseline) return current;
  const result: Record<string, unknown> = {};
  for (const [model, raw] of Object.entries(current)) {
    const entry = { ...parseObject(raw) };
    const previous = baseline.modelUsage[model] ?? {};
    for (const field of CUMULATIVE_MODEL_USAGE_FIELDS) {
      const now = finiteNonNegative(entry[field]);
      const before = previous[field] ?? 0;
      if (now === null) continue;
      if (now < before) return current;
      entry[field] = now - before;
    }
    result[model] = entry;
  }
  for (const [model, previous] of Object.entries(baseline.modelUsage)) {
    if (!(model in current) && Object.values(previous).some((value) => value > 0)) return current;
  }
  return result;
}

/** This invocation's share of a cumulative `total_cost_usd`. */
export function claudeInvocationCostUsd(totalCostUsd: unknown, baseline: ClaudeSessionTotals | null): number | null {
  const total = finiteNonNegative(totalCostUsd);
  if (total === null) return null;
  const before = baseline?.totalCostUsd ?? null;
  if (before === null || total < before) return total;
  return total - before;
}

/**
 * STUDIO-0144: what the Claude CLI's `rate_limit_event` said about the account
 * during one run. `isUsingOverage` tells included subscription usage (false)
 * from usage that consumes paid credits (true). The event is not documented,
 * so an event whose shape is not recognised is ignored and the run says
 * nothing (state unknown).
 */
export type ClaudeRateLimitSnapshot = {
  status: "allowed" | "allowed_warning" | "rejected";
  isUsingOverage: boolean | null;
  /** True when any recognised event of the run reported paid credits in use. */
  overageSeen: boolean;
  overageStatus: string | null;
  rateLimitType: string | null;
  resetsAt: string | null;
  overageResetsAt: string | null;
  utilization: number | null;
};

const CLAUDE_RATE_LIMIT_STATUSES = new Set(["allowed", "allowed_warning", "rejected"]);

function epochSecondsToIso(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** One `rate_limit_event`, normalised; null when its shape is not the known one. */
export function readClaudeRateLimitEvent(event: Record<string, unknown>): Omit<ClaudeRateLimitSnapshot, "overageSeen"> | null {
  const info = event.rate_limit_info;
  if (typeof info !== "object" || info === null || Array.isArray(info)) return null;
  const raw = info as Record<string, unknown>;
  const status = typeof raw.status === "string" && CLAUDE_RATE_LIMIT_STATUSES.has(raw.status) ? raw.status : null;
  if (!status) return null;
  if (raw.isUsingOverage !== undefined && typeof raw.isUsingOverage !== "boolean") return null;
  const utilization = typeof raw.utilization === "number" && Number.isFinite(raw.utilization) ? raw.utilization : null;
  return {
    status: status as ClaudeRateLimitSnapshot["status"],
    isUsingOverage: typeof raw.isUsingOverage === "boolean" ? raw.isUsingOverage : null,
    overageStatus: typeof raw.overageStatus === "string" ? raw.overageStatus : null,
    rateLimitType: typeof raw.rateLimitType === "string" ? raw.rateLimitType : null,
    resetsAt: epochSecondsToIso(raw.resetsAt),
    overageResetsAt: epochSecondsToIso(raw.overageResetsAt),
    utilization,
  };
}

export function parseClaudeStreamJson(stdout: string, options: { sessionBaseline?: ClaudeSessionTotals | null } = {}) {
  return createClaudeStreamParser(options)(stdout);
}

/**
 * Consume complete JSONL records once, retaining protocol accounting state.
 * Usage and cost describe this invocation only: a `sessionBaseline` (the
 * totals persisted when the resumed session's previous run ended) is
 * subtracted from the cumulative ledger of the last `result` event. Several
 * `result` events are normal with live steering; the last one is final.
 */
export function createClaudeStreamParser(options: { sessionBaseline?: ClaudeSessionTotals | null } = {}) {
  const sessionBaseline = options.sessionBaseline ?? null;
  let sessionId: string | null = null;
  let model = "";
  let finalResult: Record<string, unknown> | null = null;
  let promptBlockedReason: string | null = null;
  const assistantTexts: string[] = [];
  const messageUsage = new Map<string, UsageSummary>();
  let anonymousMessage = 0;
  const observedTotals = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  // `result.usage` covers one message; summed, it is this invocation's main loop.
  const resultUsageTotals = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  let rateLimit: ClaudeRateLimitSnapshot | null = null;

  return (stdout: string) => {
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const event = parseJson(line);
      if (!event) continue;

      const type = asString(event.type, "");
      if (type === "system" && asString(event.subtype, "") === "init") {
        sessionId = asString(event.session_id, sessionId ?? "") || sessionId;
        model = asString(event.model, model);
        continue;
      }

      if (type === "system" && asString(event.subtype, "") === "informational") {
        const outcome = parseObject(event.prompt_submit_outcome);
        if (asString(outcome.kind, "") === "blocked_by_hook") {
          promptBlockedReason = asString(outcome.reason, "").trim() || "blocked by hook";
        }
        continue;
      }

      if (type === "rate_limit_event") {
        const read = readClaudeRateLimitEvent(event);
        if (read) rateLimit = { ...read, overageSeen: (rateLimit?.overageSeen ?? false) || read.isUsingOverage === true };
        continue;
      }

      if (type === "assistant") {
        sessionId = asString(event.session_id, sessionId ?? "") || sessionId;
        const message = parseObject(event.message);
        const observed = parseObject(message.usage);
        if (Object.keys(observed).length > 0) {
          const key = asString(message.id, "") || `anonymous:${anonymousMessage++}`;
          const previous = messageUsage.get(key);
          const next = {
            inputTokens: Math.max(previous?.inputTokens ?? 0, asNumber(observed.input_tokens, 0) + asNumber(observed.cache_creation_input_tokens, 0)),
            cachedInputTokens: Math.max(previous?.cachedInputTokens ?? 0, asNumber(observed.cache_read_input_tokens, 0)),
            outputTokens: Math.max(previous?.outputTokens ?? 0, asNumber(observed.output_tokens, 0)),
          };
          observedTotals.inputTokens += next.inputTokens - (previous?.inputTokens ?? 0);
          observedTotals.outputTokens += next.outputTokens - (previous?.outputTokens ?? 0);
          observedTotals.cachedInputTokens += next.cachedInputTokens - (previous?.cachedInputTokens ?? 0);
          messageUsage.set(key, next);
        }
        const content = Array.isArray(message.content) ? message.content : [];
        for (const entry of content) {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
          const block = entry as Record<string, unknown>;
          if (asString(block.type, "") === "text") {
            const text = asString(block.text, "");
            if (text) assistantTexts.push(text);
          }
        }
        continue;
      }

      if (type === "result") {
        finalResult = event;
        sessionId = asString(event.session_id, sessionId ?? "") || sessionId;
        const resultUsage = parseObject(event.usage);
        resultUsageTotals.inputTokens += asNumber(resultUsage.input_tokens, 0) + asNumber(resultUsage.cache_creation_input_tokens, 0);
        resultUsageTotals.cachedInputTokens += asNumber(resultUsage.cache_read_input_tokens, 0);
        resultUsageTotals.outputTokens += asNumber(resultUsage.output_tokens, 0);
      }
    }

    if (!finalResult) {
      return {
        sessionId,
        model,
        costUsd: null as number | null,
        usage: messageUsage.size ? { ...observedTotals } : null,
        usageBasis: "per_run" as const,
        summary: assistantTexts.join("\n\n").trim(),
        resultJson: null as Record<string, unknown> | null,
        promptBlockedReason,
        invocationModelUsage: {} as Record<string, unknown>,
        sessionTotals: null as ClaudeSessionTotals | null,
        rateLimit,
      };
    }

    // A baseline only describes the session it was persisted for.
    const baseline = sessionBaseline && (!sessionId || sessionId === sessionBaseline.sessionId) ? sessionBaseline : null;
    const invocationModelUsage = claudeInvocationModelUsage(finalResult.modelUsage, baseline);
    const modelUsageTotals = claudeModelUsageTotals(invocationModelUsage);
    const usage: UsageSummary = modelUsageTotals ?? { ...resultUsageTotals };
    const costUsd = claudeInvocationCostUsd(finalResult.total_cost_usd, baseline);
    const summary = asString(finalResult.result, assistantTexts.join("\n\n")).trim();

    return {
      sessionId,
      model,
      costUsd,
      usage,
      // Usage and cost are this invocation's share (cumulative ledger minus
      // the resumed session's persisted baseline), so they are per-run.
      usageBasis: "per_run" as const,
      summary,
      resultJson: finalResult,
      promptBlockedReason,
      invocationModelUsage,
      sessionTotals: claudeSessionTotals(sessionId, finalResult),
      rateLimit,
    };
  };
}

function extractClaudeErrorMessages(parsed: Record<string, unknown>): string[] {
  const raw = Array.isArray(parsed.errors) ? parsed.errors : [];
  const messages: string[] = [];

  for (const entry of raw) {
    if (typeof entry === "string") {
      const msg = entry.trim();
      if (msg) messages.push(msg);
      continue;
    }

    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }

    const obj = entry as Record<string, unknown>;
    const msg = asString(obj.message, "") || asString(obj.error, "") || asString(obj.code, "");
    if (msg) {
      messages.push(msg);
      continue;
    }

    try {
      messages.push(JSON.stringify(obj));
    } catch {
      // skip non-serializable entry
    }
  }

  return messages;
}

export function extractClaudeLoginUrl(text: string): string | null {
  const match = text.match(URL_RE);
  if (!match || match.length === 0) return null;
  for (const rawUrl of match) {
    const cleaned = rawUrl.replace(/[\])}.!,?;:'\"]+$/g, "");
    if (cleaned.includes("claude") || cleaned.includes("anthropic") || cleaned.includes("auth")) {
      return cleaned;
    }
  }
  return match[0]?.replace(/[\])}.!,?;:'\"]+$/g, "") ?? null;
}

// Read a structured field the CLI wrote as a string, or as a small object.
function claudeFieldText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return String(value);
}

// Collect the parsed terminal result fields that carry an auth failure. The
// CLI writes the token-failure text to the result event, so the detector reads
// the result string, the top-level error fields, and the errors array. It never
// reads the raw stdout, so an assistant event cannot inject a token marker.
// The result of a turn-budget stop is the model's last answer, not a CLI error.
function collectClaudeTerminalText(parsed: Record<string, unknown>): string {
  return [
    isClaudeMaxTurnsResult(parsed) ? "" : asString(parsed.result, ""),
    asString(parsed.error, ""),
    claudeFieldText(parsed.api_error),
    ...extractClaudeErrorMessages(parsed),
  ]
    .map((field) => field.trim())
    .filter(Boolean)
    .join("\n");
}

// STUDIO-0064 (production, 17 Nov 2026, run 21529e7e): a terminal result that
// reports a usage limit is a limit, never a login request. That run ended on
// the weekly limit (api_error_status 429) while a tool result in its transcript
// quoted "System.UnauthorizedAccessException"; it was sealed as
// claude_auth_required and the account was marked as needing a new sign-in.
function claudeResultReportsUsageLimit(parsed: Record<string, unknown>): boolean {
  const status =
    asNumber(parsed.api_error_status, 0) || asNumber(parsed.error_status, 0);
  if (status === 429) return true;
  if (/(?:usage|rate)[_\s-]?limit/i.test(claudeFieldText(parsed.api_error))) return true;
  return (
    claudeResultIndicatesAuthFailure(parsed) &&
    CLAUDE_PROVIDER_QUOTA_RE.test(collectClaudeTerminalText(parsed))
  );
}

// Reduce a Claude CLI stdout stream to what the CLI itself wrote about a login
// (STUDIO-0064; adapted from paperclipai/paperclip#13647, commit 306451274e).
// Read when the stream has no result event (it was cut, or the CLI refused to
// start) and when the run failed.
//
// `--output-format stream-json` puts the agent's whole transcript on stdout:
// tool results, the model's text, and the CLI's own events. A transcript line
// that merely quotes "Unauthorized" (a test log, an HTTP status the agent read)
// must not decide that the account is logged out. Kept are:
// - every plain-text line: a CLI that refuses to start writes its login prompt
//   as plain text, before or outside the stream;
// - when the stream has NO result event: the `error` field the CLI sets on its
//   own events (`authentication_failed` on an assistant or system event). With a
//   result event, that event's fields are the authority.
// Never kept: the content of a message, whatever its role.
//
// The capture keeps the last MAX_CAPTURE_BYTES of stdout, so its first line can
// be the cut tail of an event: that fragment is not plain text. A first line
// that closes more braces than it opens is such a tail too, whatever its size.
// A stdout line that is a JSON object is a stream event.
function parseClaudeStreamEvent(line: string): Record<string, unknown> | null {
  const event = parseJson(line) as unknown;
  return event !== null && typeof event === "object" && !Array.isArray(event)
    ? (event as Record<string, unknown>)
    : null;
}

function claudeStdoutEventErrors(stdout: string): string {
  const errors: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const event = parseClaudeStreamEvent(rawLine.trim());
    if (!event) continue;
    const eventError = asString(event.error, "").trim();
    if (eventError) errors.push(eventError);
  }
  return errors.join("\n");
}

// A line that does not parse as JSON is plain text. On stdout, a line that
// starts a JSON object (an event the capture cut at its end) is not plain text
// either.
function isPlainClaudeLine(line: string): boolean {
  try {
    JSON.parse(line);
    return false;
  } catch {
    return true;
  }
}

function closesMoreBracesThanItOpens(line: string): boolean {
  return line.split("}").length > line.split("{").length;
}

function claudeStdoutLoginSurface(stdout: string, hasResult: boolean): string {
  const surface: string[] = [];
  const lines = stdout.split(/\r?\n/);
  const firstLineMayBeCut = stdout.length >= MAX_CAPTURE_BYTES;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (!line) continue;

    const event = parseClaudeStreamEvent(line);
    if (!event) {
      if (index === 0 && (firstLineMayBeCut || closesMoreBracesThanItOpens(line))) continue;
      if (!line.startsWith("{") && isPlainClaudeLine(line)) surface.push(line);
      continue;
    }
    if (hasResult) continue;
    const eventError = asString(event.error, "").trim();
    if (eventError) surface.push(eventError);
  }

  return surface.join("\n");
}

// Report whether the parsed terminal result marks the run as an auth failure.
// The token-failure markers apply only to a failed run. A successful probe
// whose answer text repeats an auth phrase does not classify as login required.
function claudeResultIndicatesAuthFailure(parsed: Record<string, unknown>): boolean {
  if (asBoolean(parsed.is_error, false)) return true;
  const subtype = asString(parsed.subtype, "").trim().toLowerCase();
  if (subtype.startsWith("error")) return true;
  const status =
    asNumber(parsed.api_error_status, 0) || asNumber(parsed.error_status, 0);
  if (status === 401 || status === 403) return true;
  if (asString(parsed.error, "").trim()) return true;
  return extractClaudeErrorMessages(parsed).length > 0;
}

export function detectClaudeLoginRequired(input: {
  parsed: Record<string, unknown> | null;
  stdout: string;
  stderr: string;
  /**
   * The CLI process itself failed (a non-zero exit or a signal, other than the
   * stop of a background task Claude left behind its result). Its result event
   * can carry no error mark while the login prompt is on stderr or on a plain
   * stdout line (STUDIO-0064).
   */
  processFailed?: boolean;
}): { requiresLogin: boolean; loginUrl: string | null } {
  const parsed = input.parsed ?? null;
  // The login URL keeps its broad scope: it can sit in the model's own turn.
  const loginUrl = extractClaudeLoginUrl([input.stdout, input.stderr].join("\n"));

  // A usage limit outranks every login marker (STUDIO-0064): a limit run whose
  // stderr or transcript carries a login word is a limit, not a lost login.
  if (parsed !== null && claudeResultReportsUsageLimit(parsed)) {
    return { requiresLogin: false, loginUrl };
  }

  const terminalFailed = parsed !== null && claudeResultIndicatesAuthFailure(parsed);
  // A turn-budget stop can carry the model's last answer in result. Keep that
  // prose out of both auth scans, while retaining explicit provider errors
  // (collectClaudeTerminalText leaves the result of such a stop out).
  const terminalText = terminalFailed ? collectClaudeTerminalText(parsed) : "";
  // Plain startup output, and the plain stdout lines and stderr of a failed run,
  // can carry a CLI login prompt. JSON transcript records and diagnostics after
  // success are not auth evidence. Without a result event, the stdout surface
  // also keeps the `error` field the CLI sets on its own events; it always leaves
  // out the cut head of a capture (STUDIO-0064, see claudeStdoutLoginSurface).
  const readDiagnostics = parsed === null || terminalFailed || input.processFailed === true;
  const stdoutSurface = readDiagnostics ? claudeStdoutLoginSurface(input.stdout, parsed !== null) : "";
  const stderrLines = readDiagnostics
    ? input.stderr.split(/\r?\n/).filter(isPlainClaudeLine)
    : [];
  const diagnosticText = [stdoutSurface, ...stderrLines].join("\n");
  const loginPrompt = CLAUDE_LOGIN_PROMPT_RE.test([terminalText, diagnosticText].join("\n"));
  // The token-failure markers match the parsed terminal fields of a failed run.
  // A cut stream has no result event: the CLI's own event-level `error` field
  // (never a message) is then the evidence (STUDIO-0064).
  const tokenFailure = terminalFailed
    ? CLAUDE_AUTH_TOKEN_FAILURE_RE.test(terminalText)
    : parsed === null && CLAUDE_AUTH_TOKEN_FAILURE_RE.test(claudeStdoutEventErrors(input.stdout));
  const unauthorizedStatus = parsed !== null &&
    (asNumber(parsed.api_error_status, 0) === 401 || asNumber(parsed.error_status, 0) === 401);

  return {
    requiresLogin: loginPrompt || tokenFailure || unauthorizedStatus,
    loginUrl,
  };
}

export function describeClaudeFailure(parsed: Record<string, unknown>): string | null {
  const subtype = asString(parsed.subtype, "");
  const resultText = asString(parsed.result, "").trim();
  const errors = extractClaudeErrorMessages(parsed);

  let detail = resultText;
  if (!detail && errors.length > 0) {
    detail = errors[0] ?? "";
  }

  const parts = ["Claude run failed"];
  if (subtype) parts.push(`subtype=${subtype}`);
  if (detail) parts.push(detail);
  return parts.length > 1 ? parts.join(": ") : null;
}

export function isClaudeModelNotFoundError(input: {
  parsed?: Record<string, unknown> | null;
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  const parsed = input.parsed ?? null;
  const messages = [
    input.errorMessage ?? "",
    input.stdout ?? "",
    input.stderr ?? "",
    parsed ? asString(parsed.result, "") : "",
    ...(parsed ? extractClaudeErrorMessages(parsed) : []),
  ];
  return messages.some((message) => CLAUDE_MODEL_NOT_FOUND_RE.test(message));
}

export function isClaudeMaxTurnsResult(parsed: Record<string, unknown> | null | undefined): boolean {
  if (!parsed) return false;

  const subtype = asString(parsed.subtype, "").trim().toLowerCase();
  if (subtype === "error_max_turns") return true;

  const structuredStopReasons = [
    parsed.stop_reason,
    parsed.stopReason,
    parsed.error_code,
    parsed.errorCode,
  ].map((value) => asString(value, "").trim().toLowerCase());

  return structuredStopReasons.some((reason) =>
    reason === "max_turns" ||
    reason === "max_turns_exhausted" ||
    reason === "turn_limit" ||
    reason === "turn_limit_exhausted",
  );
}

export function isClaudeRefusalResult(parsed: Record<string, unknown> | null | undefined): boolean {
  if (!parsed) return false;

  // A policy refusal exits the CLI cleanly (exitCode=0, is_error=false), so it
  // must be detected from the structured fields rather than the failure flag.
  const subtype = asString(parsed.subtype, "").trim().toLowerCase();
  if (subtype === "model_refusal" || subtype === "refusal") return true;

  const structuredStopReasons = [
    parsed.stop_reason,
    parsed.stopReason,
    parsed.error_code,
    parsed.errorCode,
  ].map((value) => asString(value, "").trim().toLowerCase());

  return structuredStopReasons.some((reason) => reason === "refusal");
}

export function isClaudeUnknownSessionError(parsed: Record<string, unknown>): boolean {
  const resultText = asString(parsed.result, "").trim();
  const allMessages = [resultText, ...extractClaudeErrorMessages(parsed)]
    .map((msg) => msg.trim())
    .filter(Boolean);

  return allMessages.some((msg) =>
    /no conversation found with session id|unknown session|session .* not found|not a valid UUID|--resume requires a valid session|is not a UUID|does not match any session title/i.test(
      msg,
    ),
  );
}

export function isClaudePoisonedPreviousMessageIdError(parsed: Record<string, unknown>): boolean {
  const resultText = asString(parsed.result, "").trim();
  const allMessages = [resultText, ...extractClaudeErrorMessages(parsed)]
    .map((msg) => msg.trim())
    .filter(Boolean);

  return allMessages.some((msg) =>
    /diagnostics\.previous_message_id.*starts with `msg_`/i.test(msg),
  );
}

export function isClaudeImageProcessingError(parsed: Record<string, unknown>): boolean {
  const resultText = asString(parsed.result, "").trim();
  const allMessages = [resultText, ...extractClaudeErrorMessages(parsed)]
    .map((msg) => msg.trim())
    .filter(Boolean);

  return allMessages.some((msg) =>
    /could not process image/i.test(msg),
  );
}

function buildClaudeTransientHaystack(input: {
  parsed?: Record<string, unknown> | null;
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): string {
  const parsed = input.parsed ?? null;
  const resultText = parsed ? asString(parsed.result, "") : "";
  const parsedErrors = parsed ? extractClaudeErrorMessages(parsed) : [];
  return [
    input.errorMessage ?? "",
    resultText,
    ...parsedErrors,
    input.stdout ?? "",
    input.stderr ?? "",
  ]
    .join("\n")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

function readTimeZoneParts(date: Date, timeZone: string) {
  const values = new Map(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return {
    year: Number.parseInt(values.get("year") ?? "", 10),
    month: Number.parseInt(values.get("month") ?? "", 10),
    day: Number.parseInt(values.get("day") ?? "", 10),
    hour: Number.parseInt(values.get("hour") ?? "", 10),
    minute: Number.parseInt(values.get("minute") ?? "", 10),
  };
}

function normalizeResetTimeZone(timeZoneHint: string | null | undefined): string | null {
  const normalized = timeZoneHint?.trim();
  if (!normalized) return null;
  if (/^(?:utc|gmt)$/i.test(normalized)) return "UTC";

  try {
    new Intl.DateTimeFormat("en-US", { timeZone: normalized }).format(new Date(0));
    return normalized;
  } catch {
    return null;
  }
}

function dateFromTimeZoneWallClock(input: {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  timeZone: string;
}): Date | null {
  let candidate = new Date(Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0));
  const targetUtc = Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const actual = readTimeZoneParts(candidate, input.timeZone);
    const actualUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0);
    const offsetMs = targetUtc - actualUtc;
    if (offsetMs === 0) break;
    candidate = new Date(candidate.getTime() + offsetMs);
  }

  const verified = readTimeZoneParts(candidate, input.timeZone);
  if (
    verified.year !== input.year ||
    verified.month !== input.month ||
    verified.day !== input.day ||
    verified.hour !== input.hour ||
    verified.minute !== input.minute
  ) {
    return null;
  }

  return candidate;
}

function nextClockTimeInTimeZone(input: {
  now: Date;
  hour: number;
  minute: number;
  timeZoneHint: string;
}): Date | null {
  const timeZone = normalizeResetTimeZone(input.timeZoneHint);
  if (!timeZone) return null;

  const nowParts = readTimeZoneParts(input.now, timeZone);
  let retryAt = dateFromTimeZoneWallClock({
    year: nowParts.year,
    month: nowParts.month,
    day: nowParts.day,
    hour: input.hour,
    minute: input.minute,
    timeZone,
  });
  if (!retryAt) return null;

  if (retryAt.getTime() <= input.now.getTime()) {
    const nextDay = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1, 0, 0, 0, 0));
    retryAt = dateFromTimeZoneWallClock({
      year: nextDay.getUTCFullYear(),
      month: nextDay.getUTCMonth() + 1,
      day: nextDay.getUTCDate(),
      hour: input.hour,
      minute: input.minute,
      timeZone,
    });
  }

  return retryAt;
}

function parseClaudeResetClockTime(clockText: string, now: Date, timeZoneHint?: string | null): Date | null {
  const normalized = clockText.trim().replace(/\s+/g, " ");
  const match = normalized.match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?/i);
  if (!match) return null;

  const hour12 = Number.parseInt(match[1] ?? "", 10);
  const minute = Number.parseInt(match[2] ?? "0", 10);
  if (!Number.isInteger(hour12) || hour12 < 1 || hour12 > 12) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  let hour24 = hour12 % 12;
  if ((match[3] ?? "").toLowerCase() === "p") hour24 += 12;

  if (timeZoneHint) {
    const explicitRetryAt = nextClockTimeInTimeZone({
      now,
      hour: hour24,
      minute,
      timeZoneHint,
    });
    if (explicitRetryAt) return explicitRetryAt;
  }

  const retryAt = new Date(now);
  retryAt.setHours(hour24, minute, 0, 0);
  if (retryAt.getTime() <= now.getTime()) {
    retryAt.setDate(retryAt.getDate() + 1);
  }
  return retryAt;
}

export function extractClaudeRetryNotBefore(
  input: {
    parsed?: Record<string, unknown> | null;
    stdout?: string | null;
    stderr?: string | null;
    errorMessage?: string | null;
  },
  now = new Date(),
): Date | null {
  const haystack = buildClaudeTransientHaystack(input);
  const match = haystack.match(CLAUDE_EXTRA_USAGE_RESET_RE);
  if (!match) return null;
  return parseClaudeResetClockTime(match[1] ?? "", now, match[2]);
}

export function isClaudeTransientUpstreamError(input: {
  parsed?: Record<string, unknown> | null;
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  const parsed = input.parsed ?? null;
  // Deterministic failures are handled by their own classifiers.
  if (parsed && (isClaudeMaxTurnsResult(parsed) || isClaudeUnknownSessionError(parsed) || isClaudePoisonedPreviousMessageIdError(parsed) || isClaudeImageProcessingError(parsed))) {
    return false;
  }
  const loginMeta = detectClaudeLoginRequired({
    parsed,
    stdout: input.stdout ?? "",
    stderr: input.stderr ?? "",
  });
  if (loginMeta.requiresLogin) return false;

  const haystack = buildClaudeTransientHaystack(input);
  if (!haystack) return false;
  if (isClaudeProviderQuotaError(input)) return false;
  return CLAUDE_TRANSIENT_UPSTREAM_RE.test(haystack);
}

export function isClaudeProviderQuotaError(input: {
  parsed?: Record<string, unknown> | null;
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  const parsed = input.parsed ?? null;
  if (parsed && (isClaudeMaxTurnsResult(parsed) || isClaudeUnknownSessionError(parsed) || isClaudePoisonedPreviousMessageIdError(parsed) || isClaudeImageProcessingError(parsed))) {
    return false;
  }
  const loginMeta = detectClaudeLoginRequired({
    parsed,
    stdout: input.stdout ?? "",
    stderr: input.stderr ?? "",
  });
  if (loginMeta.requiresLogin) return false;

  const haystack = buildClaudeTransientHaystack(input);
  if (!haystack) return false;
  return CLAUDE_PROVIDER_QUOTA_RE.test(haystack);
}
