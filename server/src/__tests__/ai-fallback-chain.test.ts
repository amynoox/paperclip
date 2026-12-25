import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agentConfigRevisions, agents, aiProviderDefaults, authUsers, companies, companyMemberships, connectionGrants, createDb, heartbeatRuns, issueComments, issueRecoveryActions, issues, toolApplications, toolConnectionInstalls, toolConnections } from "@paperclipai/db";
import {
  aiFallbackChainSchema, aiFallbackCurrentStep, aiFallbackHasUsableStep, applyAiFallbackOnSave, applyAiFallbackStep, classifyUsageLimit, describeAiFallbackUsage,
  earliestChainReset, planAiFallback, recordPaidCreditsRun, settleAiChainOnSave,
} from "../services/ai-fallback-chain.js";
import { accountUsageState, judgeAccountUsage, setAiFallbackUsageProbeForTests, type AccountUsageRead } from "../services/ai-fallback-usage.js";
import { probeAiConnectionUsage } from "../services/ai-connection-usage.js";
import { logger } from "../middleware/logger.js";
import { createProviderLimitWait } from "../services/heartbeat/provider-limit-wait.js";
import { heartbeatService } from "../services/heartbeat.js";
import { legacyExecutionNeedsReconciliationWithEvidence } from "../services/legacy-execution-recovery.js";
import { CONVERSATION_CONTINUATION_POLICY } from "../services/conversation-continuation.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

/**
 * STUDIO-0138: an agent whose Claude account reaches its usage limit moves to
 * the next account of its chain, then to Codex, and comes back up the chain
 * once the reported reset has passed. No provider is called: the limits are
 * the agent's own stopped runs.
 */
describe("usage limit classification", () => {
  it("tells a real usage limit from a passing saturation", () => {
    expect(classifyUsageLimit("Claude run failed: subtype=success: You've hit your weekly limit · resets Nov 24 at 6am (Africa/Casablanca)"))
      .toEqual({ scope: "account" });
    expect(classifyUsageLimit("You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 16th, 2026 7:27 PM."))
      .toEqual({ scope: "account" });
    expect(classifyUsageLimit("Claude usage limit reached. Your limit will reset at 6am")).toEqual({ scope: "account" });
    expect(classifyUsageLimit("You've hit your Fable limit · resets Dec 8 at 6am (Africa/Casablanca)")).toEqual({ scope: "model", model: "fable" });
    expect(classifyUsageLimit("Reconnecting... 2/5 (Selected model is at capacity. Please try a different model.)")).toBeNull();
    expect(classifyUsageLimit("API error: 429 This request would exceed your account's rate limit. Please try again later")).toBeNull();
    expect(classifyUsageLimit("adapter failed")).toBeNull();
    // STUDIO-0201: the organisation's spend limit, with the model that stopped, or without one.
    expect(classifyUsageLimit("Claude run failed: subtype=success: You've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage · your Fable limit resets Dec 25 at 9pm (Africa/Casablanca). Switch to another model to continue.")).toEqual({ scope: "model", model: "fable" });
    expect(classifyUsageLimit("You've hit your org's monthly spend limit · ask your admin to raise it")).toEqual({ scope: "account" });
    expect(classifyUsageLimit("You've hit your monthly spend limit · your weekly limit resets Dec 25 at 9pm")).toEqual({ scope: "account" });
  });

  it("refuses a chain with one step or a repeated step, and takes several Codex steps (STUDIO-0145)", () => {
    const c1 = { engine: "claude", connectionId: randomUUID(), grantId: randomUUID() } as const;
    const openai = { engine: "codex", connectionId: randomUUID(), grantId: randomUUID() } as const;
    const parse = (steps: unknown[]) => aiFallbackChainSchema.safeParse({ enabled: true, steps });
    expect(parse([c1]).success).toBe(false);
    expect(parse([c1, c1]).success).toBe(false);
    // Same engine, account, model and effort: refused, with the step named.
    expect(parse([c1, { engine: "codex" }, { engine: "codex", label: "again" }]).error?.issues[0]?.message)
      .toBe("Step 3 repeats an earlier step (same engine, account, model and effort)");
    expect(parse([c1, { ...c1, effort: "high" }, { ...c1, effort: "high" }]).success).toBe(false);
    // Several Codex steps: own sign-in, a shared OpenAI subscription, another model, another effort.
    expect(parse([c1, { engine: "codex" }, { engine: "codex", model: "x" }, openai, { ...openai, effort: "xhigh" }]).success).toBe(true);
    expect(parse([c1, { ...c1, model: "claude-opus-5-5" }, { ...c1, effort: "max" }, { engine: "codex" }]).success).toBe(true);
    // A Codex account needs both its connection and its grant; at most eight steps.
    expect(parse([c1, { engine: "codex", connectionId: openai.connectionId }]).success).toBe(false);
    expect(parse(Array.from({ length: 9 }, (_, index) => ({ ...c1, model: `m${index}` }))).success).toBe(false);
    expect(parse(Array.from({ length: 8 }, (_, index) => ({ ...c1, model: `m${index}` }))).success).toBe(true);
  });
});

/**
 * STUDIO-0145: a Codex step on a shared OpenAI subscription is judged on the
 * subscription's primary and secondary windows; its credits tell whether a full
 * account goes on paid credits or stops.
 */
describe("usage read of a shared OpenAI subscription", () => {
  const now = new Date();
  const inHours = (hours: number) => new Date(now.getTime() + hours * 60 * 60_000).toISOString();
  const read = async (body: unknown): Promise<AccountUsageRead> => {
    const result = await probeAiConnectionUsage({ provider: "openai", method: "subscription" }, JSON.stringify({ tokens: { access_token: "token" } }), {
      request: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 })) });
    // As the chain's read does (ai-fallback-usage.ts): credits left on a Codex subscription is the switch.
    const overage = result.overage ? { enabled: result.overage.enabled ?? result.overage.available, available: result.overage.available } : null;
    return { connectionId: "c", grantId: "g", status: result.status, errorCode: result.errorCode ?? null, checkedAt: result.checkedAt, limits: result.limits, overage };
  };
  const windows = (primary: number, secondary: number) => ({ rate_limit: {
    primary_window: { used_percent: primary, limit_window_seconds: 18_000, reset_at: Math.floor(Date.parse(inHours(2)) / 1000) },
    secondary_window: { used_percent: secondary, limit_window_seconds: 604_800, reset_at: Math.floor(Date.parse(inHours(60)) / 1000) },
  } });

  it("tells included usage, paid credits and an account that stops at its limit", async () => {
    const under = await read({ ...windows(40, 20), credits: { has_credits: false } });
    expect(under.limits.map(limit => limit.id)).toEqual(["codex.primary_window", "codex.secondary_window"]);
    expect(judgeAccountUsage(under, "gpt-5.5", now)).toMatchObject({ state: "free" });
    expect(accountUsageState(under, "gpt-5.5", now)).toEqual({ state: "included", until: null });
    expect(accountUsageState(await read({ ...windows(100, 20), credits: { has_credits: true, balance: "12" } }), "gpt-5.5", now))
      .toMatchObject({ state: "paid_credits" });
    expect(accountUsageState(await read({ ...windows(30, 100), credits: { unlimited: true } }), "gpt-5.5", now)).toMatchObject({ state: "paid_credits" });
    expect(accountUsageState(await read({ ...windows(100, 20), credits: { has_credits: false } }), "gpt-5.5", now)).toMatchObject({ state: "no_credits" });
    // Full, and the answer says nothing of credits: unknown.
    expect(accountUsageState(await read(windows(100, 20)), "gpt-5.5", now)).toMatchObject({ state: "unknown" });
  });
});

/**
 * STUDIO-0142: how the provider's answer becomes the windows the chain judges.
 * The answer goes through the real parser; only the network is replaced.
 */
describe("usage read of a Claude account", () => {
  const answer = (body: unknown) => probeAiConnectionUsage({ provider: "anthropic", method: "subscription" }, "token", {
    request: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 })),
  });
  const asRead = (result: Awaited<ReturnType<typeof answer>>): AccountUsageRead => ({
    connectionId: "c", grantId: "g", status: result.status, errorCode: result.errorCode ?? null, checkedAt: result.checkedAt, limits: result.limits,
    overage: result.overage ? { enabled: result.overage.enabled, available: result.overage.available } : null,
  });
  const now = new Date();
  const inHours = (hours: number) => new Date(now.getTime() + hours * 60 * 60_000).toISOString();

  it("judges the 5-hour and weekly windows, plus the window of the role's model, whatever shape the answer has", async () => {
    // Structured answer: Fable comes as a weekly window scoped to its model.
    const structured = asRead(await answer({ limits: [
      { kind: "session", percent: 40, resets_at: inHours(2) },
      { kind: "weekly_all", percent: 70, resets_at: inHours(50) },
      { kind: "weekly_scoped", percent: 100, resets_at: inHours(30), scope: { model: { id: "claude-fable-5-2", display_name: "Fable" } } },
    ] }));
    expect(structured.limits.map(limit => [limit.id, limit.scope])).toEqual([
      ["five_hour", null], ["seven_day", null], ["weekly_scoped.2", "model:claude-fable-5-2"],
    ]);
    const fable = judgeAccountUsage(structured, "claude-fable-5-2", now);
    expect(fable).toMatchObject({ state: "full", until: new Date(inHours(30)) });
    expect(fable!.windows.map(window => window.id)).toEqual(["five_hour", "seven_day", "weekly_scoped.2"]);
    // The same account is free for a role on another model.
    expect(judgeAccountUsage(structured, "claude-opus-5-5", now)).toMatchObject({ state: "free", coversModel: false });
    // Only a display name: the family still matches.
    const byName = asRead(await answer({ limits: [{ kind: "session", percent: 10 }, { kind: "weekly_all", percent: 10 },
      { kind: "weekly_scoped", percent: 30, scope: { model: { display_name: "Fable" } } }] }));
    expect(judgeAccountUsage(byName, "claude-fable-5-2", now)).toMatchObject({ state: "free", coversModel: true });
    // Flat answer: a model window named after the family.
    const flat = asRead(await answer({ five_hour: { utilization: 12, resets_at: inHours(1) }, seven_day: { utilization: 100, resets_at: inHours(20) },
      seven_day_fable: { utilization: 50 }, extra_usage: { is_enabled: true, utilization: 100, used_credits: 5000, monthly_limit: 5000 } }));
    expect(judgeAccountUsage(flat, "claude-fable-5-2", now)).toMatchObject({ state: "full", until: new Date(inHours(20)) });
    // Paid credits are not a subscription window: spent credits alone never make a step full.
    const creditsOnly = asRead(await answer({ five_hour: { utilization: 12 }, seven_day: { utilization: 30 },
      extra_usage: { is_enabled: true, utilization: 100, used_credits: 5000, monthly_limit: 5000 } }));
    expect(judgeAccountUsage(creditsOnly, "claude-fable-5-2", now)).toMatchObject({ state: "free", coversModel: false });
    // A named group is an allowance of its own, not the account's.
    const grouped = asRead(await answer({ five_hour: { utilization: 5 }, seven_day: { utilization: 5 },
      limits: [{ kind: "weekly_all", group: "chat", percent: 100 }] }));
    expect(judgeAccountUsage(grouped, "claude-fable-5-2", now)).toMatchObject({ state: "free" });
  });

  it("decides nothing on a failed read or an answer without a 5-hour or weekly window", async () => {
    const failed = await probeAiConnectionUsage({ provider: "anthropic", method: "subscription" }, "token", {
      request: vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status: 429 })) });
    expect(failed).toMatchObject({ status: "error", errorCode: "rate_limited" });
    expect(judgeAccountUsage(asRead(failed), "claude-fable-5-2", now)).toBeNull();
    const odd = asRead(await answer({ seven_day_oauth_apps: { utilization: 100 } }));
    expect(odd.status).toBe("ok");
    expect(judgeAccountUsage(odd, "claude-fable-5-2", now)).toBeNull();
    // A full window without a usable reset waits the default hour, as a failure without one does.
    const noReset = asRead(await answer({ five_hour: { utilization: 100 }, seven_day: { utilization: 10 } }));
    expect(judgeAccountUsage(noReset, "x", now)).toMatchObject({ state: "full", until: new Date(now.getTime() + 60 * 60_000) });
  });

  it("tells included usage from usage that consumes paid credits, and an account that stops at its limit", async () => {
    const full = { five_hour: { utilization: 12, resets_at: inHours(1) }, seven_day: { utilization: 100, resets_at: inHours(20) } };
    // Under its limits: included, whatever the paid credits say.
    expect(accountUsageState(asRead(await answer({ five_hour: { utilization: 12 }, seven_day: { utilization: 30 },
      extra_usage: { is_enabled: true, used_credits: 100, monthly_limit: 5000 } })), "claude-opus-5-5", now)).toEqual({ state: "included", until: null });
    // Full, paid credits on with credit left: the account continues on paid credits.
    expect(accountUsageState(asRead(await answer({ ...full, extra_usage: { is_enabled: true, used_credits: 100, monthly_limit: 5000 } })), "claude-opus-5-5", now))
      .toEqual({ state: "paid_credits", until: new Date(inHours(20)) });
    expect(accountUsageState(asRead(await answer({ ...full, spend: { enabled: true } })), "claude-opus-5-5", now)).toMatchObject({ state: "paid_credits" });
    // Full, paid credits off or spent: the account stops at its limit.
    expect(accountUsageState(asRead(await answer({ ...full, extra_usage: { is_enabled: false } })), "claude-opus-5-5", now)).toMatchObject({ state: "no_credits" });
    expect(accountUsageState(asRead(await answer({ ...full, extra_usage: { is_enabled: true, used_credits: 5000, monthly_limit: 5000 } })), "claude-opus-5-5", now))
      .toMatchObject({ state: "no_credits" });
    // Full and the read says nothing of paid credits, or the read failed: unknown.
    expect(accountUsageState(asRead(await answer(full)), "claude-opus-5-5", now)).toEqual({ state: "unknown", until: new Date(inHours(20)) });
    expect(accountUsageState(null, "claude-opus-5-5", now)).toEqual({ state: "unknown", until: null });
  });
});

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping AI fallback chain tests: ${recoveryPostgresSupport.reason}`);

describePostgres("AI fallback chain", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("ai-fallback-chain-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-ai-fallback-"));
    process.env.PAPERCLIP_HOME = home;
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  const C1 = randomUUID(), G1 = randomUUID(), C2 = randomUUID(), G2 = randomUUID(), C3 = randomUUID(), G3 = randomUUID(), OPENAI = randomUUID();
  const claudeBinding = (connectionId: string, grantId: string) => ({ provider: "anthropic", method: "subscription", mode: "shared", connectionId, grantId });
  const codexBinding = { provider: "openai", method: "subscription", mode: "responsible_user" };
  const homeClaude = { model: "claude-opus-5-5", effort: "high", cwd: "/work/role" };
  const lastCodex = { model: "gpt-5.5", modelReasoningEffort: "high", cwd: "/work/role" };

  async function seed(steps: unknown[], adapterConfig: Record<string, unknown> = homeClaude) {
    const companyId = randomUUID(), agentId = randomUUID();
    const userId = `fallback-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Fallback user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Fallback fixture", issuePrefix: `F${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Dev Unity", adapterType: "claude_local", status: "idle", adapterConfig,
      runtimeConfig: { aiConnection: claudeBinding(C1, G1), aiFallback: { enabled: true, steps } } });
    // The agent ran on Codex before: that revision gives the Codex step its model and effort.
    await db.insert(agentConfigRevisions).values({ companyId, agentId, source: "patch", changedKeys: ["adapterType"],
      createdAt: new Date(Date.now() - 10 * 24 * 60 * 60_000),
      beforeConfig: {}, afterConfig: { adapterType: "codex_local", adapterConfig: lastCodex, runtimeConfig: { aiConnection: codexBinding } } });
    return { companyId, agentId };
  }

  const defaultSteps = [
    { engine: "claude", connectionId: C1, grantId: G1, label: "Ultra rôles 1" },
    { engine: "claude", connectionId: C2, grantId: G2, label: "Ultra rôles 2" },
    { engine: "codex", label: "Codex" },
  ];

  async function limitRun(f: { companyId: string; agentId: string }, connection: Record<string, unknown>, message: string, resetInHours: number, finishedMinutesAgo = 1,
    extraResult: Record<string, unknown> = {}) {
    const finishedAt = new Date(Date.now() - finishedMinutesAgo * 60_000);
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
      status: "failed", errorCode: "provider_quota", error: message, startedAt: new Date(finishedAt.getTime() - 60_000), finishedAt,
      contextSnapshot: { aiConnection: connection },
      // Every unsuccessful Claude or Codex run carries the conversation stamp, so it is never held for reconciliation.
      resultJson: { errorFamily: "provider_quota", conversationContinuation: CONVERSATION_CONTINUATION_POLICY,
        retryNotBefore: new Date(Date.now() + resetInHours * 60 * 60_000).toISOString(), ...extraResult } }).returning();
    return run!;
  }

  /** The default OpenAI account of the role's person: with none, a run could not start on the role's own sign-in. */
  async function ownSignIn(f: { companyId: string }) {
    const connectionId = randomUUID(), grantId = randomUUID(), userId = `fallback-user-${f.companyId}`;
    const [application] = await db.insert(toolApplications).values({ companyId: f.companyId, applicationKey: `openai-${connectionId}`, name: "OpenAI", type: "rest_api" }).returning();
    await db.insert(toolConnections).values({ id: connectionId, companyId: f.companyId, applicationId: application!.id, name: "Personal", uid: `openai-${connectionId}`,
      connectionPurpose: "ai", transport: "runtime_auth", authKind: "oauth", status: "active", healthStatus: "ok", enabled: true,
      config: { ai: { provider: "openai", method: "subscription" }, aiIsolatedSubscription: true } });
    await db.insert(connectionGrants).values({ id: grantId, companyId: f.companyId, connectionId, kind: "user", status: "active", subjectUserId: userId });
    await db.insert(toolConnectionInstalls).values({ companyId: f.companyId, connectionId, targetType: "company", targetId: f.companyId });
    await db.insert(aiProviderDefaults).values({ companyId: f.companyId, userId, provider: "openai", grantId });
    return { provider: "openai", connectionId, grantId };
  }

  const runOf = async (f: { companyId: string; agentId: string }) => (await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
    status: "running", invocationSource: "automation", triggerDetail: "system", contextSnapshot: {} }).returning())[0]!.id;
  const agentOf = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!;
  const fallbackActivity = async (agentId: string) => (await db.select().from(activityLog)
    .where(and(eq(activityLog.entityId, agentId), eq(activityLog.action, "agent.updated")))
    .orderBy(activityLog.createdAt))
    .map(row => (row.details as Record<string, any>)?.aiFallback).filter(Boolean);

  it("moves to the second account, then to Codex, waits when the whole chain is full, and comes back", async () => {
    const f = await seed(defaultSteps);
    const now = () => new Date();

    // Nothing is limited: the agent stays on its first step.
    let plan = await planAiFallback(db, await agentOf(f.agentId), now());
    expect(plan).toMatchObject({ current: 0, target: 0 });

    // The first account reaches its weekly limit.
    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am (Africa/Casablanca)", 48);
    expect(await aiFallbackHasUsableStep(db, await agentOf(f.agentId), now())).toBe(true);
    plan = await planAiFallback(db, await agentOf(f.agentId), now());
    expect(plan).toMatchObject({ current: 0, target: 1 });
    expect(await applyAiFallbackStep(db, await agentOf(f.agentId), plan!, { runId: await runOf(f), now: now() })).toBe(true);
    let agent = await agentOf(f.agentId);
    expect(agent.adapterType).toBe("claude_local");
    expect(agent.adapterConfig).toEqual(homeClaude);
    expect(agent.runtimeConfig.aiConnection).toEqual(claudeBinding(C2, G2));
    expect((agent.runtimeConfig.aiFallback as any).saved.claude.adapterConfig).toEqual(homeClaude);
    const revisions = await db.select().from(agentConfigRevisions).where(and(eq(agentConfigRevisions.agentId, f.agentId), eq(agentConfigRevisions.source, "ai_fallback")));
    expect(revisions).toHaveLength(1);
    expect(await fallbackActivity(f.agentId)).toEqual([expect.objectContaining({ kind: "switch", fromStep: 1, toStep: 2, from: "Ultra rôles 1", to: "Ultra rôles 2",
      fromResetAt: expect.any(String) })]);

    // The second account reaches its limit too: Codex, with the model and effort the agent had there.
    await limitRun(f, { provider: "anthropic", connectionId: C2, grantId: G2 }, "Claude usage limit reached. Your limit will reset at 6am", 30);
    plan = await planAiFallback(db, agent, now());
    expect(plan).toMatchObject({ current: 1, target: 2 });
    expect(await applyAiFallbackStep(db, agent, plan!, { runId: await runOf(f), now: now() })).toBe(true);
    agent = await agentOf(f.agentId);
    expect(agent.adapterType).toBe("codex_local");
    expect(agent.adapterConfig).toEqual(lastCodex);
    expect(agent.runtimeConfig.aiConnection).toEqual(codexBinding);

    // A passing saturation on Codex is not a limit.
    await limitRun(f, { provider: "openai", connectionId: OPENAI }, "Reconnecting... 2/5 (Selected model is at capacity. Please try a different model.)", 1);
    expect(await planAiFallback(db, agent, now())).toMatchObject({ current: 2, target: 2 });

    // Codex reaches its limit: the whole chain is full, the wake waits for the first reset and the alert is recorded once.
    await limitRun(f, { provider: "openai", connectionId: OPENAI }, "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits", 20);
    plan = await planAiFallback(db, agent, now());
    expect(plan?.target).toBeNull();
    const firstReset = earliestChainReset(plan!)!;
    expect(firstReset.getTime()).toBeGreaterThan(Date.now() + 19 * 60 * 60_000);
    expect(firstReset.getTime()).toBeLessThan(Date.now() + 21 * 60 * 60_000);
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running",
      invocationSource: "automation", triggerDetail: "system", contextSnapshot: {} }).returning();
    const deps = {
      setRunStatusIfRunning: vi.fn(async () => ({ updated: true, run: { ...run, status: "cancelled" } })),
      setWakeupStatus: vi.fn(async () => undefined),
      appendRunEvent: vi.fn(async () => undefined),
      scheduleBoundedRetryForRun: vi.fn(async () => ({ outcome: "scheduled" })),
      releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
      finalizeAgentStatus: vi.fn(async () => undefined),
    };
    const { deferRunForProviderLimit } = createProviderLimitWait(db, deps as never);
    expect(await deferRunForProviderLimit(run!, agent, { resumingAdmittedRun: false, conversation: false })).toBe(true);
    expect(await deferRunForProviderLimit(run!, agent, { resumingAdmittedRun: false, conversation: false })).toBe(true);
    const waited = (deps.scheduleBoundedRetryForRun.mock.calls[0] as any[])[2].delayMs as number;
    expect(Math.abs(Date.now() + waited - firstReset.getTime())).toBeLessThan(10_000);
    expect((await fallbackActivity(f.agentId)).filter(entry => entry.kind === "chain_full")).toHaveLength(1);

    // The first account's reset passes: the next wake moves the agent back to it, on its own Claude settings.
    await db.update(heartbeatRuns).set({ resultJson: { errorFamily: "provider_quota", retryNotBefore: new Date(Date.now() - 60_000).toISOString() } })
      .where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.error, "You've hit your weekly limit · resets Dec 8 at 6am (Africa/Casablanca)")));
    const [next] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running",
      invocationSource: "automation", triggerDetail: "system", contextSnapshot: {} }).returning();
    deps.scheduleBoundedRetryForRun.mockClear();
    expect(await deferRunForProviderLimit(next!, agent, { resumingAdmittedRun: false, conversation: false })).toBe(true);
    expect((deps.scheduleBoundedRetryForRun.mock.calls[0] as any[])[2].delayMs).toBeLessThan(5_000);
    agent = await agentOf(f.agentId);
    expect(agent.adapterType).toBe("claude_local");
    expect(agent.adapterConfig).toEqual(homeClaude);
    expect(agent.runtimeConfig.aiConnection).toEqual(claudeBinding(C1, G1));
    expect((agent.runtimeConfig.aiFallback as any).saved.codex.adapterConfig).toEqual(lastCodex);
    expect((await fallbackActivity(f.agentId)).map(entry => [entry.kind, entry.fromStep, entry.toStep]))
      .toEqual(expect.arrayContaining([["switch", 1, 2], ["switch", 2, 3], ["chain_full", 3, undefined], ["return", 3, 1]]));

    // On its first step and free again, the agent starts work without waiting.
    const [free] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running",
      invocationSource: "automation", triggerDetail: "system", contextSnapshot: {} }).returning();
    expect(await deferRunForProviderLimit(free!, agent, { resumingAdmittedRun: false, conversation: false })).toBe(false);
  }, 60_000);

  it("retries a run stopped on a usage limit at once when another step is usable, and waits for a reset when none is", async () => {
    const heartbeat = heartbeatService(db);
    const f = await seed(defaultSteps), codex = await ownSignIn(f);
    const latestFailed = async () => (await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "failed"))))
      .sort((a, b) => b.finishedAt!.getTime() - a.finishedAt!.getTime())[0]!;
    const retryOf = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId)))[0];

    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48);
    const first = await latestFailed();
    // The run is not held for reconciliation: the chain moves the agent to a fresh session on its next step.
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, first)).toBe(false);
    const firstRetry = await heartbeat.scheduleBoundedRetry(first.id);
    expect(firstRetry, JSON.stringify(firstRetry)).toMatchObject({ outcome: "scheduled" });
    const soon = await retryOf(first.id);
    expect(soon).toMatchObject({ status: "scheduled_retry" });
    expect(soon!.scheduledRetryAt!.getTime()).toBeLessThan(Date.now() + 15 * 60_000);

    // Every other step is out of allowance too: the retry waits for the chain's earliest reset.
    await limitRun(f, { provider: "anthropic", connectionId: C2, grantId: G2 }, "You've hit your weekly limit · resets Dec 8 at 6am", 30, 2);
    await limitRun(f, codex, "You’ve hit your usage limit. Try again at Dec 6th, 2026 7:27 PM.", 20, 3);
    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 47, 0);
    const second = await latestFailed();
    expect(second.id).not.toBe(first.id);
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, second)).toBe(false);
    expect(await heartbeat.scheduleBoundedRetry(second.id)).toMatchObject({ outcome: "scheduled" });
    // The retry waits for the chain's earliest reset, Codex in 20 hours, not the failed account's 47.
    const twentyHours = Date.now() + 20 * 60 * 60_000;
    expect(Math.abs((await retryOf(second.id))!.scheduledRetryAt!.getTime() - twentyHours)).toBeLessThan(5 * 60_000);
    // The full chain is reported once.
    expect((await fallbackActivity(f.agentId)).filter(entry => entry.kind === "chain_full")).toHaveLength(1);
  }, 60_000);

  it("as a running server plays it: after Ultra 1, Ultra 2 and Codex, the retry waits for the chain's earliest reset and alerts once", async () => {
    const heartbeat = heartbeatService(db);
    const f = await seed(defaultSteps);
    const retryOf = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId)))[0];
    // A limit reported before any provider work: the run is retried, not held for reconciliation.
    const beforeWork = { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } };
    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48, 30, beforeWork);
    let plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
    expect(await applyAiFallbackStep(db, await agentOf(f.agentId), plan!, { runId: await runOf(f), now: new Date() })).toBe(true);
    await limitRun(f, { provider: "anthropic", connectionId: C2, grantId: G2 }, "You've hit your weekly limit · resets Dec 8 at 6am", 10, 20, beforeWork);
    plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
    expect(await applyAiFallbackStep(db, await agentOf(f.agentId), plan!, { runId: await runOf(f), now: new Date() })).toBe(true);
    expect((await agentOf(f.agentId)).adapterType).toBe("codex_local");

    // Codex reaches its limit last, with the latest reset of all: the chain's earliest is Ultra 2, in 10 hours.
    const codexStop = await limitRun(f, { provider: "openai", connectionId: OPENAI }, "You’ve hit your usage limit. Try again later.", 40, 1, beforeWork);
    expect(await heartbeat.scheduleBoundedRetry(codexStop.id)).toMatchObject({ outcome: "scheduled" });
    const retry = await retryOf(codexStop.id);
    expect(retry).toMatchObject({ status: "scheduled_retry" });
    const tenHours = Date.now() + 10 * 60 * 60_000;
    expect(Math.abs(retry!.scheduledRetryAt!.getTime() - tenHours)).toBeLessThan(5 * 60_000);
    const alerts = (await fallbackActivity(f.agentId)).filter(entry => entry.kind === "chain_full");
    expect(alerts).toHaveLength(1);
    expect(Math.abs(Date.parse(alerts[0].resetAt) - tenHours)).toBeLessThan(5 * 60_000);

    // A second stop before that reset does not repeat the alert.
    const again = await limitRun(f, { provider: "openai", connectionId: OPENAI }, "You’ve hit your usage limit. Try again later.", 40, 0, beforeWork);
    expect(await heartbeat.scheduleBoundedRetry(again.id)).toMatchObject({ outcome: "scheduled" });
    expect((await fallbackActivity(f.agentId)).filter(entry => entry.kind === "chain_full")).toHaveLength(1);
  }, 60_000);

  it("tries a lighter model on the same account when only one model family is limited", async () => {
    const f = await seed([
      { engine: "claude", connectionId: C1, grantId: G1 },
      { engine: "claude", connectionId: C1, grantId: G1, model: "claude-opus-5-5" },
      { engine: "claude", connectionId: C2, grantId: G2 },
    ], { ...homeClaude, model: "claude-fable-5-2" });
    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your Fable limit · resets Dec 8 at 6am (Africa/Casablanca)", 72);
    const plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
    expect(plan).toMatchObject({ current: 0, target: 1 });
    expect(await applyAiFallbackStep(db, await agentOf(f.agentId), plan!, { runId: await runOf(f), now: new Date() })).toBe(true);
    let agent = await agentOf(f.agentId);
    expect(agent.adapterConfig).toMatchObject({ model: "claude-opus-5-5" });
    expect(agent.runtimeConfig.aiConnection).toEqual(claudeBinding(C1, G1));
    // The account itself then reaches its limit: the next account, back on the agent's own model.
    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 72);
    const next = await planAiFallback(db, agent, new Date());
    expect(next).toMatchObject({ current: 1, target: 2 });
    expect(await applyAiFallbackStep(db, agent, next!, { runId: await runOf(f), now: new Date() })).toBe(true);
    agent = await agentOf(f.agentId);
    expect(agent.adapterConfig).toMatchObject({ model: "claude-fable-5-2" });
    expect(agent.runtimeConfig.aiConnection).toEqual(claudeBinding(C2, G2));
  }, 60_000);

  it("stays out of the way when the chain is off or the agent was set outside it by hand", async () => {
    const off = await seed(defaultSteps);
    await db.update(agents).set({ runtimeConfig: { aiConnection: claudeBinding(C1, G1), aiFallback: { enabled: false, steps: defaultSteps } } })
      .where(eq(agents.id, off.agentId));
    expect(await planAiFallback(db, await agentOf(off.agentId), new Date())).toBeNull();
    // Without a chain in use, a run stopped on a usage limit waits for its own account's reset.
    await limitRun(off, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48);
    const [held] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, off.agentId), eq(heartbeatRuns.status, "failed")));
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, held!)).toBe(false);
    expect(await heartbeatService(db).scheduleBoundedRetry(held!.id)).toMatchObject({ outcome: "scheduled" });
    const [waiting] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, held!.id));
    expect(Math.abs(waiting!.scheduledRetryAt!.getTime() - (Date.now() + 48 * 60 * 60_000))).toBeLessThan(5 * 60_000);
    const manual = await seed(defaultSteps);
    await db.update(agents).set({ runtimeConfig: { aiConnection: claudeBinding(randomUUID(), randomUUID()), aiFallback: { enabled: true, steps: defaultSteps } } })
      .where(eq(agents.id, manual.agentId));
    expect(await planAiFallback(db, await agentOf(manual.agentId), new Date())).toBeNull();
  }, 60_000);

  // Record risk B: a move must not spend the role's failure retries (two), or the third stop of a chain would end
  // the role's work with no retry at all.
  it("moves three times in a row without spending the role's failure retries, then waits for the chain's earliest reset", async () => {
    const heartbeat = heartbeatService(db);
    const f = await seed([
      { engine: "claude", connectionId: C1, grantId: G1 },
      { engine: "claude", connectionId: C2, grantId: G2 },
      { engine: "claude", connectionId: C3, grantId: G3 },
      { engine: "codex" },
    ]);
    const codex = await ownSignIn(f);
    const retryOf = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId)))[0];
    const weekly = "You've hit your weekly limit · resets Dec 8 at 6am";
    let failed = await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, weekly, 40, 3);
    const next: Array<[Record<string, unknown>, number, string]> = [
      [{ provider: "anthropic", connectionId: C2, grantId: G2 }, 30, weekly],
      [{ provider: "anthropic", connectionId: C3, grantId: G3 }, 20, weekly],
      [codex, 10, "You’ve hit your usage limit. Try again later."],
    ];
    for (const [connection, resetInHours, message] of next) {
      expect(await heartbeat.scheduleBoundedRetry(failed.id)).toMatchObject({ outcome: "scheduled" });
      const retry = (await retryOf(failed.id))!;
      expect(retry.scheduledRetryAt!.getTime()).toBeLessThan(Date.now() + 60_000);
      // The retry moves the agent before it runs, then stops on the next account's limit.
      const plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
      expect(await applyAiFallbackStep(db, await agentOf(f.agentId), plan!, { runId: retry.id, now: new Date() })).toBe(true);
      const finishedAt = new Date();
      failed = (await db.update(heartbeatRuns).set({ status: "failed", errorCode: "provider_quota", error: message,
        startedAt: new Date(finishedAt.getTime() - 60_000), finishedAt,
        contextSnapshot: { ...(retry.contextSnapshot ?? {}), aiConnection: connection },
        resultJson: { errorFamily: "provider_quota", conversationContinuation: CONVERSATION_CONTINUATION_POLICY,
          retryNotBefore: new Date(Date.now() + resetInHours * 60 * 60_000).toISOString() } })
        .where(eq(heartbeatRuns.id, retry.id)).returning())[0]!;
    }
    expect((await agentOf(f.agentId)).adapterType).toBe("codex_local");
    // Three moves, then every step is out of allowance: the role still gets its retry, at the earliest reset (Codex, 10 h).
    expect(await heartbeat.scheduleBoundedRetry(failed.id)).toMatchObject({ outcome: "scheduled" });
    const waiting = (await retryOf(failed.id))!;
    expect(Math.abs(waiting.scheduledRetryAt!.getTime() - (Date.now() + 10 * 60 * 60_000))).toBeLessThan(5 * 60_000);
    expect((await fallbackActivity(f.agentId)).map(entry => entry.kind).sort()).toEqual(["chain_full", "switch", "switch", "switch"]);
  }, 60_000);

  // Negative control of the record: on the official release alone, a limit with no reported reset stops the role with no retry.
  it("moves on a limit with no reported reset, where a role without a chain is stopped", async () => {
    const heartbeat = heartbeatService(db);
    const stopWithoutReset = async (f: { companyId: string; agentId: string }) => {
      const finishedAt = new Date(Date.now() - 60_000);
      const message = "You've hit your weekly limit.";
      return (await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
        status: "failed", errorCode: "provider_quota", error: message, startedAt: new Date(finishedAt.getTime() - 60_000), finishedAt,
        contextSnapshot: { aiConnection: { provider: "anthropic", connectionId: C1, grantId: G1 } },
        resultJson: { errorFamily: "provider_quota", conversationContinuation: CONVERSATION_CONTINUATION_POLICY,
          providerFailure: { schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn", category: "quota_exhausted",
            message, retryability: "requires_action" } } }).returning())[0]!;
    };
    const chained = await seed(defaultSteps);
    const stopped = await stopWithoutReset(chained);
    expect(await heartbeat.scheduleBoundedRetry(stopped.id)).toMatchObject({ outcome: "scheduled" });
    const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, stopped.id));
    expect(retry!.scheduledRetryAt!.getTime()).toBeLessThan(Date.now() + 60_000);
    expect(await planAiFallback(db, await agentOf(chained.agentId), new Date())).toMatchObject({ current: 0, target: 1 });

    const alone = await seed(defaultSteps);
    await db.update(agents).set({ runtimeConfig: { aiConnection: claudeBinding(C1, G1) } }).where(eq(agents.id, alone.agentId));
    const refused = await stopWithoutReset(alone);
    expect(await heartbeat.scheduleBoundedRetry(refused.id)).toMatchObject({ outcome: "not_scheduled" });
  }, 60_000);

  it("holds a moved run one second with no reset time, and leaves the chain alone on an SSH host's own sign-in", async () => {
    const f = await seed(defaultSteps);
    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48);
    const dependencies = (sshAuthentication?: () => Promise<"host" | "managed" | null | "undecided">) => ({
      setRunStatusIfRunning: vi.fn(async (_id: string, _status: string, _patch: Record<string, any>) => ({ updated: true, run: null })),
      setWakeupStatus: vi.fn(async () => undefined),
      appendRunEvent: vi.fn(async () => undefined),
      scheduleBoundedRetryForRun: vi.fn(async (_run: unknown, _agent: unknown, _opts: Record<string, any>) => ({ outcome: "scheduled" })),
      releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
      finalizeAgentStatus: vi.fn(async () => undefined),
      ...(sshAuthentication ? { sshAuthentication } : {}),
    });
    const options = { resumingAdmittedRun: false, conversation: false };
    const running = async () => (await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running",
      invocationSource: "automation", triggerDetail: "system", contextSnapshot: {} }).returning())[0]!;

    // The harness signs in with the SSH host's own login, or the environment is not known yet: no move.
    for (const ssh of ["host", "undecided"] as const) {
      const deps = dependencies(async () => ssh);
      await createProviderLimitWait(db, deps as never).deferRunForProviderLimit(await running(), await agentOf(f.agentId), options);
      expect((await agentOf(f.agentId)).runtimeConfig.aiConnection).toEqual(claudeBinding(C1, G1));
      expect(deps.setRunStatusIfRunning.mock.calls.map(call => call[2].errorCode)).not.toContain("ai_fallback_move");
    }

    // The agent's own account: it moves, and the run waits one second with no reset time and no usage-limit code,
    // so no usage limit card can show this wait.
    const deps = dependencies(async () => "managed");
    expect(await createProviderLimitWait(db, deps as never).deferRunForProviderLimit(await running(), await agentOf(f.agentId), options)).toBe(true);
    expect((await agentOf(f.agentId)).runtimeConfig.aiConnection).toEqual(claudeBinding(C2, G2));
    const patch = deps.setRunStatusIfRunning.mock.calls[0]![2];
    expect(patch.errorCode).toBe("ai_fallback_move");
    expect(patch.resultJson).not.toHaveProperty("providerLimitWait");
    expect(patch.resultJson).not.toHaveProperty("retryAt");
    expect(patch.resultJson.aiFallbackMove).toEqual({ fromStep: 1, toStep: 2, engine: "claude" });
    expect(deps.scheduleBoundedRetryForRun.mock.calls[0]![2].delayMs).toBe(1000);
  }, 60_000);

  // Dispatch leaves a conversation turn, and a run on an SSH host's own sign-in, on the account it has. Their retries
  // must not repeat for ever in the lane that spends nothing.
  it.each([
    { name: "a conversation turn", conversation: true, sshAuthentication: null, connection: { provider: "anthropic", connectionId: C1, grantId: G1 } },
    { name: "an SSH host's own sign-in", conversation: false, sshAuthentication: "host" as const, connection: null },
  ])("stops retrying a usage limit when the retries start without a move: $name", async ({ conversation, sshAuthentication, connection }) => {
    const heartbeat = heartbeatService(db);
    const f = await seed(defaultSteps);
    // The first step's account is out of allowance and the second one is free: the chain answers "move" each time.
    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48);
    const message = "You've hit your weekly limit.";
    const stopped = (context: Record<string, unknown>) => {
      const finishedAt = new Date();
      const { aiConnection: _previous, ...rest } = context;
      return { status: "failed" as const, errorCode: "provider_quota", error: message, startedAt: new Date(finishedAt.getTime() - 1_000), finishedAt,
        contextSnapshot: { ...rest, ...(connection ? { aiConnection: connection } : {}) },
        resultJson: { errorFamily: "provider_quota", conversationContinuation: CONVERSATION_CONTINUATION_POLICY,
          providerFailure: { schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn", category: "quota_exhausted",
            message, retryability: "requires_action" } } };
    };
    let failed = (await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      triggerDetail: "system", ...stopped({}) }).returning())[0]!;
    const outcomes: string[] = [];
    const { deferRunForProviderLimit } = createProviderLimitWait(db, dispatchDeps() as never);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect(await planAiFallback(db, await agentOf(f.agentId), new Date())).toMatchObject({ current: 0, target: 1 });
      const scheduled = await heartbeat.scheduleBoundedRetry(failed.id);
      outcomes.push(scheduled.outcome);
      if (scheduled.outcome !== "scheduled") break;
      const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, failed.id));
      // The run starts as it is, on the same account, and stops on the same limit.
      expect(await deferRunForProviderLimit(retry!, await agentOf(f.agentId), { resumingAdmittedRun: false, conversation, sshAuthentication })).toBe(false);
      failed = (await db.update(heartbeatRuns).set(stopped(retry!.contextSnapshot ?? {})).where(eq(heartbeatRuns.id, retry!.id)).returning())[0]!;
    }
    expect(outcomes).toEqual(["scheduled", "scheduled", "scheduled", "retry_exhausted"]);
    expect((await agentOf(f.agentId)).runtimeConfig.aiConnection).toEqual(claudeBinding(C1, G1));
  }, 60_000);

  // The server's own dispatch and retry scheduler, no stand-in: the hold of a move is a wait before any provider work,
  // so its retry is accepted and the task keeps its lock.
  it("as a running server plays it: a move keeps the task and starts it again one second later, with nothing to reconcile", async () => {
    const heartbeat = heartbeatService(db);
    const f = await seed(defaultSteps);
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Work", status: "todo", assigneeAgentId: f.agentId,
      responsibleUserId: `fallback-user-${f.companyId}`, issueNumber: 1 });
    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48);
    const woken = await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId }, contextSnapshot: { issueId } });
    await heartbeat.drainActiveRunExecutions();

    expect((await agentOf(f.agentId)).runtimeConfig.aiConnection).toEqual(claudeBinding(C2, G2));
    const [held] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, woken!.id));
    expect(held).toMatchObject({ status: "cancelled", errorCode: "ai_fallback_move", runtimeMode: "legacy" });
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, held!)).toBe(false);
    const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, held!.id));
    expect(retry).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "ai_connection_pool_wait" });
    expect(retry!.scheduledRetryAt!.getTime() - held!.finishedAt!.getTime()).toBeLessThanOrEqual(2_000);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue!.executionRunId).toBe(retry!.id);
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId))).toEqual([]);
  }, 60_000);

  // A person replied on a task whose run was held: the run that carries the reply reached a usage limit.
  async function limitedReply(f: { companyId: string; agentId: string }, connection: Record<string, unknown>, resetInHours: number) {
    const userId = `fallback-user-${f.companyId}`, issueId = randomUUID(), commentId = randomUUID(), body = "Please continue.";
    await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Work", status: "in_progress", assigneeAgentId: f.agentId,
      responsibleUserId: userId, issueNumber: 1 });
    const [source] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      status: "failed", createdAt: new Date("2020-01-01T00:00:00Z"), startedAt: new Date("2020-01-01T00:00:00Z"),
      finishedAt: new Date("2020-01-01T00:01:00Z"), contextSnapshot: { issueId } }).returning();
    const [comment] = await db.insert(issueComments).values({ id: commentId, companyId: f.companyId, issueId, authorType: "user",
      authorUserId: userId, body }).returning();
    const reply = { previousRunId: source!.id, commentId };
    const run = await limitRun(f, connection, "You've hit your weekly limit · resets Dec 8 at 6am", resetInHours);
    const contextSnapshot = { aiConnection: connection, issueId, taskId: issueId, wakeReason: "issue_commented", wakeCommentId: commentId,
      previousRunId: source!.id, explicitUserContinuation: reply };
    await db.update(heartbeatRuns).set({ contextSnapshot, responsibleUserId: userId }).where(eq(heartbeatRuns.id, run.id));
    await db.update(issues).set({ executionRunId: run.id, executionLockedAt: new Date() }).where(eq(issues.id, issueId));
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: source!.id, status: "resolved", outcome: "cancelled",
      nextAction: "User continued.", evidence: { explicitUserContinuation: { runId: run.id, ...reply, actorId: userId,
        recordedAt: new Date().toISOString(), commentUpdatedAt: comment!.updatedAt.toISOString(),
        commentBodyHash: createHash("sha256").update(body).digest("hex") } } });
    return { run, issueId, commentId };
  }
  const retryOf = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId)))[0];
  const lockOf = async (issueId: string) => (await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.executionRunId;

  it("waits for the chain's reset when a person's reply meets a full chain, and keeps the reply", async () => {
    const heartbeat = heartbeatService(db);
    const f = await seed(defaultSteps);
    const beforeWork = { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } };
    await limitRun(f, { provider: "anthropic", connectionId: C2, grantId: G2 }, "You've hit your weekly limit · resets Dec 8 at 6am", 72, 20, beforeWork);
    await limitRun(f, { provider: "openai", connectionId: OPENAI }, "You’ve hit your usage limit. Try again later.", 60, 10, beforeWork);
    const { run, issueId, commentId } = await limitedReply(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, 48);
    expect(await heartbeat.scheduleBoundedRetry(run.id)).toMatchObject({ outcome: "scheduled" });
    const retry = await retryOf(run.id);
    expect(retry).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "ai_connection_pool_wait",
      contextSnapshot: { wakeCommentId: commentId, explicitUserContinuation: { previousRunId: run.id, commentId } } });
    expect(retry!.contextSnapshot).not.toHaveProperty("aiFallbackMoveFrom");
    const wait = retry!.scheduledRetryAt!.getTime() - Date.now();
    expect(wait).toBeGreaterThan(47 * 60 * 60_000);
    expect(wait).toBeLessThan(49 * 60 * 60_000);
    expect(await lockOf(issueId)).toBe(retry!.id);
  }, 60_000);

  it("carries a person's reply through the move to the next account", async () => {
    const heartbeat = heartbeatService(db);
    const f = await seed(defaultSteps);
    const { run, issueId, commentId } = await limitedReply(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, 48);
    expect(await heartbeat.scheduleBoundedRetry(run.id)).toMatchObject({ outcome: "scheduled" });
    const first = await retryOf(run.id);
    expect(first!.scheduledRetryAt!.getTime() - Date.now()).toBeLessThanOrEqual(2_000);

    await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 5_000));
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect((await agentOf(f.agentId)).runtimeConfig.aiConnection).toEqual(claudeBinding(C2, G2));
    const held = await retryOf(run.id);
    expect(held).toMatchObject({ id: first!.id, status: "cancelled", errorCode: "ai_fallback_move" });
    const second = await retryOf(held!.id);
    expect(second).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "ai_connection_pool_wait",
      contextSnapshot: { wakeCommentId: commentId, explicitUserContinuation: { previousRunId: held!.id, commentId } } });
    expect(await lockOf(issueId)).toBe(second!.id);
  }, 60_000);

  it("STUDIO-0204: retries a role called by a comment on another role's task, after its run started and stopped on its limit", async () => {
    const heartbeat = heartbeatService(db);
    const f = await seed(defaultSteps);
    const userId = `fallback-user-${f.companyId}`, assignee = randomUUID(), issueId = randomUUID(), commentId = randomUUID();
    await db.insert(agents).values({ id: assignee, companyId: f.companyId, name: "Assignee", adapterType: "claude_local", status: "idle", adapterConfig: homeClaude, runtimeConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Another role's work", status: "in_progress", assigneeAgentId: assignee, responsibleUserId: userId, issueNumber: 1 });
    await db.insert(issueComments).values({ id: commentId, companyId: f.companyId, issueId, authorType: "user", authorUserId: userId, body: "Can you check this?" });
    const connection = { provider: "anthropic", connectionId: C1, grantId: G1 };
    const run = await limitRun(f, connection, "You've hit your weekly limit · resets Dec 8 at 6am", 48);
    await db.update(heartbeatRuns).set({ responsibleUserId: userId, runnerProfileJson: { aiConnectionNonAssigneeCommentWake: true },
      contextSnapshot: { aiConnection: connection, issueId, taskId: issueId, wakeReason: "issue_comment_mentioned", wakeCommentId: commentId } }).where(eq(heartbeatRuns.id, run.id));
    expect(await heartbeat.scheduleBoundedRetry(run.id)).toMatchObject({ outcome: "scheduled" });
    const mark = { wakeCommentId: commentId, aiConnectionBusyDeferredWhileAssignee: false };
    const first = await retryOf(run.id);
    expect(first).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "ai_connection_pool_wait", contextSnapshot: mark });
    // It starts, moves the role to the next account, and its own retry is let through too.
    await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 5_000));
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(await retryOf(run.id)).toMatchObject({ id: first!.id, status: "cancelled", errorCode: "ai_fallback_move" });
    const second = await retryOf(first!.id);
    expect(second).toMatchObject({ status: "scheduled_retry", contextSnapshot: mark });
    await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 5_000));
    expect((await retryOf(first!.id))!.status).toBe("queued");
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, second!.id));
  }, 60_000);

  it("does not start a person's reply again once the reply was edited", async () => {
    const heartbeat = heartbeatService(db);
    const f = await seed(defaultSteps);
    const { run, commentId } = await limitedReply(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, 48);
    await db.update(issueComments).set({ body: "Something else.", updatedAt: new Date() }).where(eq(issueComments.id, commentId));
    expect(await heartbeat.scheduleBoundedRetry(run.id)).toMatchObject({ outcome: "not_scheduled", errorCode: "continuation_user_authorization_missing" });
    expect(await retryOf(run.id)).toBeUndefined();
  }, 60_000);

  const dispatchDeps = () => ({
    setRunStatusIfRunning: vi.fn(async (runId: string) => ({ updated: true, run: { id: runId, status: "cancelled" } })),
    setWakeupStatus: vi.fn(async () => undefined),
    appendRunEvent: vi.fn(async () => undefined),
    scheduleBoundedRetryForRun: vi.fn(async () => ({ outcome: "scheduled" })),
    releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
    finalizeAgentStatus: vi.fn(async () => undefined),
  });
  const runningRun = async (f: { companyId: string; agentId: string }) => (await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
    status: "running", invocationSource: "automation", triggerDetail: "system", contextSnapshot: {} }).returning())[0]!;

  // The limits an account reported count in the usual wait only on a grant that exists and is active.
  async function connectClaude(companyId: string) {
    const connectionId = randomUUID(), grantId = randomUUID();
    const [application] = await db.insert(toolApplications).values({ companyId, applicationKey: `anthropic-${connectionId}`,
      name: "Anthropic", type: "rest_api" }).returning();
    await db.insert(toolConnections).values({ id: connectionId, companyId, applicationId: application!.id, name: "Ultra rôles 1", uid: `claude-${connectionId}`,
      connectionPurpose: "ai", transport: "runtime_auth", authKind: "oauth", status: "active", enabled: true });
    await db.insert(connectionGrants).values({ id: grantId, companyId, connectionId, kind: "organization", status: "active" });
    return { connectionId, grantId };
  }
  const automatic = { resumingAdmittedRun: false, conversation: false };

  it("starts work on the lighter model of the same account once the chain moved there, whatever the limited model's reset", async () => {
    const f = await seed(defaultSteps);
    const account = await connectClaude(f.companyId);
    await db.update(agents).set({ adapterConfig: { ...homeClaude, model: "claude-fable-5-2" }, runtimeConfig: {
      aiConnection: claudeBinding(account.connectionId, account.grantId), aiFallback: { enabled: true, steps: [
        { engine: "claude", ...account },
        { engine: "claude", ...account, model: "claude-opus-5-5" },
        { engine: "claude", connectionId: C2, grantId: G2 },
      ] } } }).where(eq(agents.id, f.agentId));
    await limitRun(f, { provider: "anthropic", ...account }, "You've hit your Fable limit · resets Dec 8 at 6am (Africa/Casablanca)", 72);
    const deps = dispatchDeps();
    const { deferRunForProviderLimit } = createProviderLimitWait(db, deps as never);
    // The move itself holds the run one second.
    expect(await deferRunForProviderLimit(await runningRun(f), await agentOf(f.agentId), automatic)).toBe(true);
    expect((await agentOf(f.agentId)).adapterConfig).toMatchObject({ model: "claude-opus-5-5" });
    expect(deps.setRunStatusIfRunning).toHaveBeenCalledTimes(1);
    // Then the work starts: the limit on record is the other model's.
    expect(await deferRunForProviderLimit(await runningRun(f), await agentOf(f.agentId), automatic)).toBe(false);
    expect(deps.setRunStatusIfRunning).toHaveBeenCalledTimes(1);

    // Without a chain in use, the usual wait still holds the same agent on that account.
    await db.update(agents).set({ runtimeConfig: { aiConnection: claudeBinding(account.connectionId, account.grantId) } }).where(eq(agents.id, f.agentId));
    expect(await deferRunForProviderLimit(await runningRun(f), await agentOf(f.agentId), automatic)).toBe(true);
    expect((deps.setRunStatusIfRunning.mock.calls[1] as any[])[2].errorCode).toBe("provider_limit_wait");
  }, 60_000);

  it("starts work on a usable step after a passing saturation, a chain just saved included, but not on an SSH host's limited own login", async () => {
    const f = await seed(defaultSteps);
    const account = await connectClaude(f.companyId);
    const steps = [{ engine: "claude", ...account }, { engine: "claude", connectionId: C2, grantId: G2 }];
    const binding = claudeBinding(account.connectionId, account.grantId);
    const saturated = "API Error: Selected model is at capacity. Please try a different model.";
    const chain = async (pending: Record<string, unknown> = {}) => {
      await db.update(agents).set({ runtimeConfig: { aiConnection: binding, aiFallback: { enabled: true, steps, ...pending } } })
        .where(eq(agents.id, f.agentId));
      return agentOf(f.agentId);
    };
    await limitRun(f, { provider: "anthropic", ...account }, saturated, 5);
    const deps = dispatchDeps();
    const { deferRunForProviderLimit } = createProviderLimitWait(db, deps as never);
    expect(await planAiFallback(db, await chain(), new Date())).toMatchObject({ current: 0, target: 0 });
    expect(await deferRunForProviderLimit(await runningRun(f), await chain(), automatic)).toBe(false);
    // STUDIO-0145: a chain just saved whose first step the agent is already on: nothing to move, the run starts too.
    expect(await deferRunForProviderLimit(await runningRun(f), await chain({ pendingApply: "current" }), automatic)).toBe(false);
    expect((await agentOf(f.agentId)).runtimeConfig.aiFallback).not.toHaveProperty("pendingApply");
    expect(deps.setRunStatusIfRunning).not.toHaveBeenCalled();

    // On the SSH host's own login, no account is recorded and the chain cannot judge it: the usual wait decides.
    await limitRun(f, {}, "You've hit your weekly limit · resets Dec 8 at 6am", 5);
    for (const pending of [{}, { pendingApply: "current" }]) {
      deps.setRunStatusIfRunning.mockClear();
      expect(await deferRunForProviderLimit(await runningRun(f), await chain(pending), { ...automatic, sshAuthentication: "host" })).toBe(true);
      expect((deps.setRunStatusIfRunning.mock.calls[0] as any[])[2].errorCode).toBe("provider_limit_wait");
    }
  }, 60_000);

  it("STUDIO-0204: keeps the call of a role by a comment on another role's task through each hold", async () => {
    const f = await seed(defaultSteps);
    const deps = dispatchDeps();
    const { deferRunForProviderLimit } = createProviderLimitWait(db, deps as never);
    const patchOf = (call: number) => (deps.setRunStatusIfRunning.mock.calls[call] as any[])[2];
    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit", 48);
    const called = { ...await runningRun(f), runnerProfileJson: { aiConnectionNonAssigneeCommentWake: true }, contextSnapshot: { issueId: "task" } };
    expect(await deferRunForProviderLimit(called as never, await agentOf(f.agentId), automatic)).toBe(true);
    expect(patchOf(0)).toMatchObject({ errorCode: "ai_fallback_move", contextSnapshot: { issueId: "task", aiConnectionBusyDeferredWhileAssignee: false } });
    // Its retry is held once more: the mark goes on with it.
    await limitRun(f, { provider: "anthropic", connectionId: C2, grantId: G2 }, "You've hit your weekly limit", 48);
    const retry = { ...await runningRun(f), scheduledRetryReason: "ai_connection_pool_wait", contextSnapshot: patchOf(0).contextSnapshot };
    expect(await deferRunForProviderLimit(retry as never, await agentOf(f.agentId), automatic)).toBe(true);
    expect(patchOf(1).contextSnapshot).toEqual(patchOf(0).contextSnapshot);
  }, 60_000);

  it("STUDIO-0145: applies a Claude step's effort, a Codex step's shared OpenAI subscription, then the role's own sign-in", async () => {
    const OA = randomUUID(), OG = randomUUID();
    const steps = [
      { engine: "claude", connectionId: C1, grantId: G1, label: "ULTRA 1" },
      { engine: "claude", connectionId: C2, grantId: G2, effort: "max", label: "ULTRA 2" },
      { engine: "codex", connectionId: OA, grantId: OG, model: "gpt-5.5-mini", effort: "xhigh", label: "OpenAI studio" },
      { engine: "codex", label: "Codex" },
    ];
    const f = await seed(steps);
    const now = () => new Date();
    await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48);
    let plan = await planAiFallback(db, await agentOf(f.agentId), now());
    expect(plan).toMatchObject({ current: 0, target: 1 });
    expect(await applyAiFallbackStep(db, await agentOf(f.agentId), plan!, { runId: await runOf(f), now: now() })).toBe(true);
    let agent = await agentOf(f.agentId);
    // The step's effort replaces the role's own; its model stays the role's.
    expect(agent.adapterConfig).toEqual({ ...homeClaude, effort: "max" });
    expect(agent.runtimeConfig.aiConnection).toEqual(claudeBinding(C2, G2));
    expect(aiFallbackCurrentStep(agent)).toBe(1);

    await limitRun(f, { provider: "anthropic", connectionId: C2, grantId: G2 }, "You've hit your weekly limit · resets Dec 8 at 6am", 30);
    plan = await planAiFallback(db, agent, now());
    expect(plan).toMatchObject({ current: 1, target: 2 });
    expect(await applyAiFallbackStep(db, agent, plan!, { runId: await runOf(f), now: now() })).toBe(true);
    agent = await agentOf(f.agentId);
    expect(agent.adapterType).toBe("codex_local");
    expect(agent.adapterConfig).toEqual({ ...lastCodex, model: "gpt-5.5-mini", modelReasoningEffort: "xhigh" });
    expect(agent.runtimeConfig.aiConnection).toEqual({ provider: "openai", method: "subscription", mode: "shared", connectionId: OA, grantId: OG });
    // The role's own Claude settings are kept, not the step's effort.
    expect((agent.runtimeConfig.aiFallback as any).saved.claude.adapterConfig).toEqual(homeClaude);
    expect(aiFallbackCurrentStep(agent)).toBe(2);

    // The shared subscription stops a run on its limit: the role's own sign-in, with its own Codex settings.
    await limitRun(f, { provider: "openai", connectionId: OA, grantId: OG }, "You’ve hit your usage limit. Try again later.", 20);
    plan = await planAiFallback(db, agent, now());
    expect(plan).toMatchObject({ current: 2, target: 3 });
    expect(await applyAiFallbackStep(db, agent, plan!, { runId: await runOf(f), now: now() })).toBe(true);
    agent = await agentOf(f.agentId);
    expect(agent.adapterConfig).toEqual(lastCodex);
    expect(agent.runtimeConfig.aiConnection).toEqual(codexBinding);
    expect(aiFallbackCurrentStep(agent)).toBe(3);
    // A limit of the shared subscription never blocks the role's own sign-in.
    expect((await planAiFallback(db, agent, now()))?.blockedUntil[3]).toBeNull();
  }, 60_000);

  it("STUDIO-0201: judges the role's own sign-in on the account it means now", async () => {
    const f = await seed(defaultSteps);
    const userId = `fallback-user-${f.companyId}`, otherUserId = `other-user-${f.companyId}`;
    await db.insert(authUsers).values({ id: otherUserId, name: "Other user", email: `${otherUserId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    const [application] = await db.insert(toolApplications).values({ companyId: f.companyId, applicationKey: `openai-${randomUUID()}`, name: "OpenAI", type: "rest_api" }).returning();
    const account = async (owner: string) => {
      const connectionId = randomUUID(), grantId = randomUUID();
      await db.insert(toolConnections).values({ id: connectionId, companyId: f.companyId, applicationId: application!.id, name: "Personal", uid: `openai-${connectionId}`,
        connectionPurpose: "ai", transport: "runtime_auth", authKind: "oauth", status: "active", healthStatus: "ok", enabled: true,
        config: { ai: { provider: "openai", method: "subscription" }, aiIsolatedSubscription: true } });
      await db.insert(connectionGrants).values({ id: grantId, companyId: f.companyId, connectionId, kind: "user", status: "active", subjectUserId: owner });
      await db.insert(toolConnectionInstalls).values({ companyId: f.companyId, connectionId, targetType: "company", targetId: f.companyId });
      return { connectionId, grantId };
    };
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalId: otherUserId, principalType: "user", status: "active", membershipRole: "member" });
    const before = await account(userId), after = await account(userId), other = await account(otherUserId);
    const choose = (grantId: string) => db.insert(aiProviderDefaults).values({ companyId: f.companyId, userId, provider: "openai", grantId })
      .onConflictDoUpdate({ target: [aiProviderDefaults.companyId, aiProviderDefaults.userId, aiProviderDefaults.provider], set: { grantId } });
    await db.insert(aiProviderDefaults).values({ companyId: f.companyId, userId: otherUserId, provider: "openai", grantId: other.grantId });
    await choose(before.grantId);
    const stopped = await limitRun(f, { provider: "openai", ...before }, "You’ve hit your usage limit. Try again later.", 48);
    const own = async (responsibleUserId?: string) =>
      (await planAiFallback(db, await agentOf(f.agentId), new Date(), { responsibleUserId }))!.blockedUntil[2];
    // The account that stopped is still the default: held. For another person's run, their account decides.
    expect(await own(userId)).toBeInstanceOf(Date);
    expect(await own(otherUserId)).toBeNull();
    // Another default: the old account's limit no longer counts.
    await choose(after.grantId);
    expect(await own(userId)).toBeNull();
    // With no run at hand, the person of the role's latest run is meant.
    await db.update(heartbeatRuns).set({ responsibleUserId: userId }).where(eq(heartbeatRuns.id, stopped.id));
    expect(await own()).toBeNull();
    await choose(before.grantId);
    expect(await own()).toBeInstanceOf(Date);
    // STUDIO-0204: the default account was removed and none was chosen since: a run could not start on it.
    await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, before.grantId));
    expect(await own(userId)).toBe("unavailable");
  }, 60_000);

  it("STUDIO-0145: the CEO and Super Dev Unity all-Claude chains behave exactly as before", async () => {
    const steps = [
      { engine: "claude", connectionId: C1, grantId: G1, label: "ULTRA 1" },
      { engine: "claude", connectionId: C2, grantId: G2, label: "ULTRA 2" },
    ];
    const play = async (name: string) => {
      const f = await seed(steps);
      await db.update(agents).set({ name }).where(eq(agents.id, f.agentId));
      const start = await planAiFallback(db, await agentOf(f.agentId), new Date());
      await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48);
      const plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
      const moved = await applyAiFallbackStep(db, await agentOf(f.agentId), plan!, { runId: await runOf(f), now: new Date() });
      const agent = await agentOf(f.agentId);
      return {
        start: [start?.current, start?.target, start?.ownSettingsCurrent], plan: [plan?.current, plan?.target, plan?.ownSettingsCurrent], moved,
        adapterType: agent.adapterType, adapterConfig: agent.adapterConfig, aiConnection: agent.runtimeConfig.aiConnection,
        saved: (agent.runtimeConfig.aiFallback as any).saved, current: aiFallbackCurrentStep(agent),
        activity: (await fallbackActivity(f.agentId)).map(({ recordedAt: _at, fromResetAt: _reset, agentName: _name, usageState, ...entry }) =>
          ({ ...entry, usageState: { ...usageState, checkedAt: null } })),
      };
    };
    const ceo = await play("CEO");
    const superDev = await play("Studio Super Dev Unity");
    expect(superDev).toEqual(ceo);
    // The same as STUDIO-0138: the second account, with the role's own model and effort.
    expect(ceo).toMatchObject({ start: [0, 0, true], plan: [0, 1, true], moved: true, adapterType: "claude_local", adapterConfig: homeClaude,
      aiConnection: claudeBinding(C2, G2), current: 1 });
    expect(ceo.saved.claude.adapterConfig).toEqual(homeClaude);
    expect(ceo.activity).toEqual([expect.objectContaining({ kind: "switch", fromStep: 1, toStep: 2 })]);
  }, 60_000);

  it("STUDIO-0145: step 1 of a chain just saved is what the role runs on, at once between runs, before the next run during one", async () => {
    const steps = [
      { engine: "claude", connectionId: C2, grantId: G2, effort: "low", label: "Ultra rôles 2" },
      { engine: "claude", connectionId: C1, grantId: G1, label: "Ultra rôles 1" },
    ];
    const save = async (agentId: string) => {
      const existing = await agentOf(agentId);
      const next = settleAiChainOnSave(existing, existing.adapterType, existing.adapterConfig, { ...existing.runtimeConfig, aiFallback: { enabled: true, steps } });
      expect(next!.aiFallback).toMatchObject({ pendingApply: "current" });
      await db.update(agents).set({ runtimeConfig: next! }).where(eq(agents.id, agentId));
    };
    const onStepOne = (agent: Awaited<ReturnType<typeof agentOf>>) => {
      expect(agent.adapterConfig).toEqual({ ...homeClaude, effort: "low" });
      expect(agent.runtimeConfig.aiConnection).toEqual(claudeBinding(C2, G2));
      expect((agent.runtimeConfig.aiFallback as any).pendingApply).toBeUndefined();
      expect((agent.runtimeConfig.aiFallback as any).saved.claude.adapterConfig).toEqual(homeClaude);
      expect(aiFallbackCurrentStep(agent)).toBe(0);
    };

    // No live run: the save applies step 1 at once.
    const idle = await seed(defaultSteps);
    await save(idle.agentId);
    expect(await applyAiFallbackOnSave(db, idle.agentId, new Date())).toBe(true);
    onStepOne(await agentOf(idle.agentId));
    expect((await fallbackActivity(idle.agentId)).at(-1)).toMatchObject({ kind: "apply", fromStep: 2, toStep: 1 });
    // Saved again unchanged: nothing more to apply.
    const applied = await agentOf(idle.agentId);
    expect(settleAiChainOnSave(applied, applied.adapterType, applied.adapterConfig, applied.runtimeConfig)).toBe(applied.runtimeConfig);
    expect(await applyAiFallbackOnSave(db, idle.agentId, new Date())).toBe(false);

    // A live run: nothing changes under it; the chain stays marked.
    const busy = await seed(defaultSteps);
    await save(busy.agentId);
    const live = await runningRun(busy);
    expect(await applyAiFallbackOnSave(db, busy.agentId, new Date())).toBe(false);
    let agent = await agentOf(busy.agentId);
    expect(agent.adapterConfig).toEqual(homeClaude);
    expect(agent.runtimeConfig.aiConnection).toEqual(claudeBinding(C1, G1));
    expect((agent.runtimeConfig.aiFallback as any).pendingApply).toBe("current");
    // The run ends. The next one applies step 1 before it starts, then starts again at once on it.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, live.id));
    const deps = dispatchDeps();
    const gate = createProviderLimitWait(db, deps as never);
    expect(await gate.deferRunForProviderLimit(await runningRun(busy), agent, { resumingAdmittedRun: false, conversation: false })).toBe(true);
    expect((deps.scheduleBoundedRetryForRun.mock.calls[0] as any[])[2].delayMs).toBeLessThan(5_000);
    agent = await agentOf(busy.agentId);
    onStepOne(agent);
    expect(await gate.deferRunForProviderLimit(await runningRun(busy), agent, { resumingAdmittedRun: false, conversation: false })).toBe(false);

    // A role already on step 1: the mark is settled without a move.
    const already = await seed([{ engine: "claude", connectionId: C1, grantId: G1 }, { engine: "claude", connectionId: C2, grantId: G2 }]);
    const marked = await agentOf(already.agentId);
    await db.update(agents).set({ runtimeConfig: { ...marked.runtimeConfig, aiFallback: { ...(marked.runtimeConfig.aiFallback as object), pendingApply: "current" } } })
      .where(eq(agents.id, already.agentId));
    expect(await gate.deferRunForProviderLimit(await runningRun(already), await agentOf(already.agentId), { resumingAdmittedRun: false, conversation: false })).toBe(false);
    expect(((await agentOf(already.agentId)).runtimeConfig.aiFallback as any).pendingApply).toBeUndefined();
    expect((await agentOf(already.agentId)).runtimeConfig.aiConnection).toEqual(claudeBinding(C1, G1));
  }, 60_000);

  it("STUDIO-0145: settings changed by hand keep the chain out of the way", () => {
    const steps = [{ engine: "claude", connectionId: C1, grantId: G1 }, { engine: "claude", connectionId: C2, grantId: G2 }];
    const runtimeConfig = { aiConnection: claudeBinding(C1, G1), aiFallback: { enabled: true, steps } };
    const existing = { adapterType: "claude_local", adapterConfig: homeClaude, runtimeConfig };
    const pending = { ...existing, runtimeConfig: { ...runtimeConfig, aiFallback: { ...runtimeConfig.aiFallback, pendingApply: "current" } } };
    // A chain marked and left as it is, the settings changed by hand: the mark goes, the hand change stays.
    expect(settleAiChainOnSave(pending, "claude_local", { ...homeClaude, effort: "max" }, pending.runtimeConfig)!.aiFallback).toEqual(runtimeConfig.aiFallback);
    expect(settleAiChainOnSave(pending, "claude_local", homeClaude, { ...pending.runtimeConfig, aiConnection: claudeBinding(randomUUID(), randomUUID()) })!.aiFallback)
      .toEqual(runtimeConfig.aiFallback);
    // Nothing changed by hand: the mark stays.
    expect(settleAiChainOnSave(pending, "claude_local", homeClaude, pending.runtimeConfig)).toBe(pending.runtimeConfig);
    // A new chain saved together with a hand change: the hand settings are the role's own, kept when it moves.
    expect(settleAiChainOnSave(existing, "claude_local", { ...homeClaude, effort: "max" }, { ...runtimeConfig, aiFallback: { enabled: true, steps: [...steps].reverse() } })!.aiFallback)
      .toMatchObject({ pendingApply: "current" });
    // A chain turned off is never marked.
    expect(settleAiChainOnSave(pending, "claude_local", homeClaude, { ...runtimeConfig, aiFallback: { enabled: false, steps } })!.aiFallback)
      .toEqual({ enabled: false, steps });
  });

  it("STUDIO-0145: a save that changes nothing a step sets keeps the pending switch", () => {
    const steps = [{ engine: "claude", connectionId: C2, grantId: G2, model: "claude-sonnet-5-5" }, { engine: "claude", connectionId: C1, grantId: G1 }];
    const runtimeConfig = { aiConnection: claudeBinding(C1, G1), aiFallback: { enabled: true, steps, pendingApply: "current" } };
    const pending = { adapterType: "claude_local", adapterConfig: homeClaude, runtimeConfig };
    // The same settings sent again with an empty key, or with another setting the chain does not set: the mark stays.
    expect(settleAiChainOnSave(pending, "claude_local", { ...homeClaude, env: {} }, runtimeConfig)).toBe(runtimeConfig);
    expect(settleAiChainOnSave(pending, "claude_local", { ...homeClaude, cwd: "/work/other" }, runtimeConfig)).toBe(runtimeConfig);
    // A model changed by hand still cancels it.
    expect((settleAiChainOnSave(pending, "claude_local", { ...homeClaude, env: {}, model: "claude-haiku-5-5" }, runtimeConfig)!.aiFallback as any).pendingApply)
      .toBeUndefined();
    // Codex: the legacy effort key sent under its new name is the same effort.
    const codexChain = { enabled: true, steps: [{ engine: "codex", model: "gpt-5.5" }], pendingApply: "current" };
    const codex = { adapterType: "codex_local", adapterConfig: { model: "gpt-5.4", reasoningEffort: "high" }, runtimeConfig: { aiFallback: codexChain } };
    expect(settleAiChainOnSave(codex, "codex_local", { model: "gpt-5.4", modelReasoningEffort: "high" }, codex.runtimeConfig)).toBe(codex.runtimeConfig);

    // On a step that set the model, the role's own settings are kept aside: other settings of the save go there, with its own model.
    const ownAside = { adapterConfig: homeClaude, aiConnection: claudeBinding(C1, G1) };
    const onStep = {
      adapterType: "claude_local", adapterConfig: { ...homeClaude, model: "claude-sonnet-5-5" },
      runtimeConfig: { aiConnection: claudeBinding(C2, G2), aiFallback: { enabled: true, steps, saved: { claude: ownAside }, pendingApply: "saved" } },
    };
    const next = settleAiChainOnSave(onStep, "claude_local", { ...onStep.adapterConfig, env: { LANG: "fr" } }, onStep.runtimeConfig)!;
    expect(next.aiFallback).toMatchObject({ pendingApply: "saved", saved: { claude: { adapterConfig: { ...homeClaude, env: { LANG: "fr" } }, aiConnection: claudeBinding(C1, G1) } } });
    expect(settleAiChainOnSave(onStep, "claude_local", onStep.adapterConfig, onStep.runtimeConfig)).toBe(onStep.runtimeConfig);
  });

  /**
   * STUDIO-0142. The provider read is replaced by a fake that answers per
   * account and counts its calls; no test reads a real account or holds a token.
   */
  describe("with the usage each account reports", () => {
    const C3 = randomUUID(), G3 = randomUUID();
    type Shape = { five?: number; week?: number; model?: [string, number]; credits?: { enabled: boolean | null; available: boolean | null } } | "fail" | "odd";
    let shapes: Record<string, Shape> = {};
    const calls: string[] = [];
    const window = (id: string, usedPercent: number, scope: string | null = null) => ({ id, label: id, scope, usedPercent, windowDurationSeconds: null,
      resetsAt: new Date(Date.now() + 30 * 60 * 60_000).toISOString(), used: null, limit: null, remaining: null, unit: "percent", allowed: null,
      remainingPercent: Math.max(0, 100 - usedPercent), limitReached: usedPercent >= 100 });
    const SECRET = "sk-ant-oat01-never-in-a-trace";
    function install(next: Record<string, Shape>) {
      shapes = next;
      calls.length = 0;
      setAiFallbackUsageProbeForTests(async (_db, account) => {
        calls.push(account.connectionId);
        const shape = shapes[account.connectionId];
        // A read that fails on the credential: the error carries a token, which must never reach a trace.
        if (!shape || shape === "fail") throw new Error(`could not use ${SECRET}`);
        if (shape === "odd") return { status: "ok", checkedAt: new Date().toISOString(), limits: [window("seven_day_oauth_apps", 100) as any] };
        return { status: "ok", checkedAt: new Date().toISOString(), overage: shape.credits ?? null, limits: [
          ...(shape.five === undefined ? [] : [window("five_hour", shape.five)]),
          ...(shape.week === undefined ? [] : [window("seven_day", shape.week)]),
          ...(shape.model ? [window("weekly_scoped.2", shape.model[1], `model:${shape.model[0]}`)] : []),
        ] as any };
      });
    }
    afterAll(() => setAiFallbackUsageProbeForTests());

    const ultra = [
      { engine: "claude", connectionId: C1, grantId: G1, label: "Subscription Claude ULTRA 1" },
      { engine: "claude", connectionId: C2, grantId: G2, label: "Subscription Claude ULTRA 2" },
      { engine: "claude", connectionId: C3, grantId: G3, label: "Claude du studio" },
    ];
    async function secondRole(f: { companyId: string }, aiConnection = claudeBinding(C1, G1)) {
      const agentId = randomUUID();
      await db.insert(agents).values({ id: agentId, companyId: f.companyId, name: "Game Designer", adapterType: "claude_local", status: "idle",
        adapterConfig: homeClaude, runtimeConfig: { aiConnection, aiFallback: { enabled: true, steps: ultra } } });
      return { companyId: f.companyId, agentId };
    }

    it("STUDIO-0201: opens the last step again when credits are added after it stopped, less and less often if it stops again", async () => {
      const f = await seed(ultra);
      const full = { five: 100, week: 100 };
      const target = async () => (await planAiFallback(db, await agentOf(f.agentId), new Date()))!.target;
      await limitRun(f, { provider: "anthropic", connectionId: C3, grantId: G3 }, "You've hit your weekly limit", 48, 10);
      install({ [C1]: full, [C2]: full, [C3]: { ...full, credits: { enabled: false, available: false } } });
      expect(await target()).toBeNull();
      // Paid credits never open a step that is not the last.
      install({ [C1]: { ...full, credits: { enabled: true, available: null } }, [C2]: full, [C3]: { ...full, credits: { enabled: false, available: false } } });
      expect(await target()).toBeNull();
      install({ [C1]: full, [C2]: full, [C3]: { ...full, credits: { enabled: true, available: null } } });
      expect(await target()).toBe(2);
      // It stopped again 5 minutes ago although it reads as having credits: not tried again before 15 minutes.
      const again = await limitRun(f, { provider: "anthropic", connectionId: C3, grantId: G3 }, "You've hit your weekly limit", 48, 5);
      expect(await target()).toBeNull();
      await db.update(heartbeatRuns).set({ finishedAt: new Date(Date.now() - 16 * 60_000) }).where(eq(heartbeatRuns.id, again.id));
      await db.update(heartbeatRuns).set({ finishedAt: new Date(Date.now() - 40 * 60_000) })
        .where(and(eq(heartbeatRuns.agentId, f.agentId), sql`${heartbeatRuns.id} <> ${again.id}`));
      expect(await target()).toBe(2);
      // Three runs that stopped together are one attempt: credits added since open the step at once.
      const g = await seed(ultra);
      for (const minutes of [2, 2.2, 2.4]) await limitRun(g, { provider: "anthropic", connectionId: C3, grantId: G3 }, "You've hit your weekly limit", 48, minutes);
      expect((await planAiFallback(db, await agentOf(g.agentId), new Date()))!.target).toBe(2);
    }, 60_000);

    it("comes back to step 1 as soon as its account reads under its limits, without waiting for the announced reset", async () => {
      const f = await seed(ultra);
      // Ultra 1 stopped a run 10 minutes ago and announced a reset in two days.
      await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48, 10);
      install({});
      // Counter-proof: no usable read, studio.42's rule: step 2 until the reset.
      let plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
      expect(plan).toMatchObject({ current: 0, target: 1 });
      expect(await applyAiFallbackStep(db, await agentOf(f.agentId), plan!, { runId: await runOf(f), now: new Date() })).toBe(true);
      expect((await agentOf(f.agentId)).runtimeConfig.aiConnection).toEqual(claudeBinding(C2, G2));
      plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
      expect(plan).toMatchObject({ current: 1, target: 1 });
      // The read shows Ultra 1 under its limits: back to step 1 at once.
      install({ [C1]: { five: 20, week: 96 }, [C2]: { five: 10, week: 10 }, [C3]: { five: 0, week: 0 } });
      plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
      expect(plan).toMatchObject({ current: 1, target: 0 });
      expect(await applyAiFallbackStep(db, await agentOf(f.agentId), plan!, { runId: await runOf(f), now: new Date() })).toBe(true);
      expect((await agentOf(f.agentId)).runtimeConfig.aiConnection).toEqual(claudeBinding(C1, G1));
      expect((await fallbackActivity(f.agentId)).at(-1)).toMatchObject({ kind: "return", fromStep: 2, toStep: 1 });
      // A run that stops after that read still counts until the next read.
      await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48, 0);
      plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
      expect(plan).toMatchObject({ current: 0, target: 1 });
      expect(calls.filter(id => id === C1)).toHaveLength(1);
    }, 60_000);

    it("passes over a full account without a failed run, for a second role too, with one read per account", async () => {
      const first = await seed(ultra);
      const second = await secondRole(first);
      install({ [C1]: { five: 30, week: 100 }, [C2]: { five: 10, week: 40 }, [C3]: { five: 0, week: 0 } });
      // No run ever failed on Ultra 1: the read alone passes it over.
      for (const role of [first, second]) {
        const plan = await planAiFallback(db, await agentOf(role.agentId), new Date());
        expect(plan).toMatchObject({ current: 0, target: 1, limits: [] });
        expect(plan!.blockedUntil[0]).toBeInstanceOf(Date);
        expect(await applyAiFallbackStep(db, await agentOf(role.agentId), plan!, { runId: await runOf(role), now: new Date() })).toBe(true);
      }
      expect((await agentOf(second.agentId)).runtimeConfig.aiConnection).toEqual(claudeBinding(C2, G2));
      // One read per account for both roles, not one per role.
      expect([...calls].sort()).toEqual([C1, C2, C3].sort());
      // Counter-proof: the read failing, the second role would have stayed on Ultra 1 and paid a failed run there.
      const third = await secondRole(first);
      install({});
      expect(await planAiFallback(db, await agentOf(third.agentId), new Date())).toMatchObject({ current: 0, target: 0 });
    }, 60_000);

    it("reads an account added to the chain, and a role's model window when the read gives it", async () => {
      const f = await seed(ultra.slice(0, 2), { ...homeClaude, model: "claude-fable-5-2" });
      install({ [C1]: { five: 10, week: 50, model: ["claude-fable-5-2", 100] }, [C2]: { five: 100, week: 60 }, [C3]: { five: 5, week: 5 } });
      // Ultra 1 is full for Fable, Ultra 2 for everyone; Ultra 2 is the last step, so it stays the last resort.
      expect(await planAiFallback(db, await agentOf(f.agentId), new Date())).toMatchObject({ current: 0, target: 1 });
      // The studio account is added at the end of the chain: it is read and chosen, Ultra 2 is passed over.
      await db.update(agents).set({ runtimeConfig: { aiConnection: claudeBinding(C1, G1), aiFallback: { enabled: true, steps: ultra } } }).where(eq(agents.id, f.agentId));
      expect(await planAiFallback(db, await agentOf(f.agentId), new Date())).toMatchObject({ current: 0, target: 2 });
      expect(calls).toContain(C3);
      // A Fable failure counts while the read gives no Fable window, and stops counting once it does.
      const g = await seed(ultra, { ...homeClaude, model: "claude-fable-5-2" });
      await limitRun(g, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your Fable limit · resets Dec 8 at 6am", 48, 10);
      install({ [C1]: { five: 10, week: 50 }, [C2]: { five: 10, week: 10 }, [C3]: { five: 0, week: 0 } });
      expect(await planAiFallback(db, await agentOf(g.agentId), new Date())).toMatchObject({ current: 0, target: 1 });
      install({ [C1]: { five: 10, week: 50, model: ["Fable", 40] }, [C2]: { five: 10, week: 10 }, [C3]: { five: 0, week: 0 } });
      expect(await planAiFallback(db, await agentOf(g.agentId), new Date())).toMatchObject({ current: 0, target: 0 });
    }, 60_000);

    it("never passes over the last step, even full of subscription usage", async () => {
      const f = await seed(ultra);
      install({ [C1]: { five: 100, week: 100 }, [C2]: { five: 100, week: 100 }, [C3]: { five: 100, week: 100 } });
      const plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
      expect(plan).toMatchObject({ current: 0, target: 2 });
      expect(plan!.blockedUntil[2]).toBeNull();
      // Counter-proof: the same account placed before the last step is passed over.
      const g = await seed([ultra[2], ultra[0], ultra[1]]);
      await db.update(agents).set({ runtimeConfig: { aiConnection: claudeBinding(C3, G3), aiFallback: { enabled: true, steps: [ultra[2], ultra[0], ultra[1]] } } }).where(eq(agents.id, g.agentId));
      expect((await planAiFallback(db, await agentOf(g.agentId), new Date()))!.blockedUntil[0]).toBeInstanceOf(Date);
    }, 60_000);

    describe("on the last step, included usage and paid credits apart", () => {
      const credits = { enabled: true, available: null };
      const full = { five: 30, week: 100 };
      const deps = () => ({
        setRunStatusIfRunning: vi.fn(async () => ({ updated: true, run: null })),
        setWakeupStatus: vi.fn(async () => undefined),
        appendRunEvent: vi.fn(async () => undefined),
        scheduleBoundedRetryForRun: vi.fn(async () => ({ outcome: "scheduled" })),
        releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
        finalizeAgentStatus: vi.fn(async () => undefined),
      });
      async function dispatch(f: { companyId: string; agentId: string }, options = { resumingAdmittedRun: false, conversation: false }) {
        const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running",
          invocationSource: "automation", triggerDetail: "system", contextSnapshot: {} }).returning();
        return createProviderLimitWait(db, deps() as never).deferRunForProviderLimit(run!, await agentOf(f.agentId), options);
      }
      const kinds = async (agentId: string) => (await fallbackActivity(agentId)).map(entry => entry.kind);
      const paid = (list: string[]) => list.filter(kind => kind.startsWith("paid_credits"));

      it("moves silently on included usage, and alerts once per episode only when the studio account consumes paid credits", async () => {
        const f = await seed(ultra);
        // Both subscriptions full, the studio account under its limits: a silent move, marked as the last step.
        install({ [C1]: full, [C2]: full, [C3]: { five: 0, week: 10, credits } });
        expect(await dispatch(f)).toBe(true);
        expect((await fallbackActivity(f.agentId)).at(-1)).toMatchObject({ kind: "switch", fromStep: 1, toStep: 3, lastStep: true,
          usageState: { state: "included", until: null, errorCode: null } });
        expect(await dispatch(f)).toBe(false);
        expect(paid(await kinds(f.agentId))).toEqual([]);
        // Its included usage runs out and it continues on paid credits: one alert, the work goes on.
        install({ [C1]: full, [C2]: full, [C3]: { ...full, credits } });
        expect(await dispatch(f)).toBe(false);
        expect(await dispatch(f)).toBe(false);
        expect(paid(await kinds(f.agentId))).toEqual(["paid_credits"]);
        const alert = (await fallbackActivity(f.agentId)).at(-1);
        expect(alert).toMatchObject({ kind: "paid_credits", agentName: "Dev Unity", step: 3, stepLabel: "Claude du studio", lastStep: true,
          usageState: "paid_credits", model: "claude-opus-5-5", includedAgainAt: expect.any(String), checkedAt: expect.any(String), errorCode: null });
        // Included again: the episode ends, once.
        install({ [C1]: full, [C2]: full, [C3]: { five: 0, week: 10, credits } });
        expect(await dispatch(f)).toBe(false);
        expect(await dispatch(f)).toBe(false);
        expect(paid(await kinds(f.agentId))).toEqual(["paid_credits", "paid_credits_end"]);
        // A read that cannot tell: a distinct alert, once; then paid credits confirmed: the paid credits alert too.
        install({ [C1]: full, [C2]: full, [C3]: full });
        expect(await dispatch(f)).toBe(false);
        install({ [C1]: full, [C2]: full, [C3]: "fail" });
        expect(await dispatch(f)).toBe(false);
        expect(paid(await kinds(f.agentId))).toEqual(["paid_credits", "paid_credits_end", "paid_credits_unknown"]);
        expect((await fallbackActivity(f.agentId)).at(-1)).toMatchObject({ kind: "paid_credits_unknown", usageState: "unknown", errorCode: "overage_unreported" });
        install({ [C1]: full, [C2]: full, [C3]: { ...full, credits } });
        expect(await dispatch(f)).toBe(false);
        expect(paid(await kinds(f.agentId))).toEqual(["paid_credits", "paid_credits_end", "paid_credits_unknown", "paid_credits"]);
        // Ultra 1 has included usage again: it wins, the return closes the episode.
        install({ [C1]: { five: 0, week: 50 }, [C2]: full, [C3]: { ...full, credits } });
        expect(await dispatch(f)).toBe(true);
        expect((await fallbackActivity(f.agentId)).at(-1)).toMatchObject({ kind: "return", fromStep: 3, toStep: 1, lastStep: false,
          usageState: { state: "included" } });
        // No account address, no token, no connection in any of these activities.
        const written = JSON.stringify(await fallbackActivity(f.agentId));
        for (const secret of [SECRET, C1, C2, C3, G1, G2, G3, "@"]) expect(written).not.toContain(secret);
      }, 60_000);

      it("alerts at once on arriving full on paid credits, never when the account stops at its limit, and for a conversation turn too", async () => {
        const f = await seed(ultra);
        install({ [C1]: full, [C2]: full, [C3]: { ...full, credits } });
        expect(await dispatch(f)).toBe(true);
        expect((await kinds(f.agentId)).slice(-2)).toEqual(["switch", "paid_credits"]);
        expect((await fallbackActivity(f.agentId)).at(-2)).toMatchObject({ toStep: 3, lastStep: true, usageState: { state: "paid_credits" } });
        expect(await dispatch(f)).toBe(false);
        expect(paid(await kinds(f.agentId))).toEqual(["paid_credits"]);
        // A studio account without paid credits stops at its limit: no alert (a run that fails there reports the full chain).
        const g = await seed(ultra);
        install({ [C1]: full, [C2]: full, [C3]: { ...full, credits: { enabled: false, available: false } } });
        expect(await dispatch(g)).toBe(true);
        expect(await dispatch(g)).toBe(false);
        expect(paid(await kinds(g.agentId))).toEqual([]);
        expect((await fallbackActivity(g.agentId)).at(-1)).toMatchObject({ kind: "switch", usageState: { state: "no_credits" } });
        // A conversation turn starts at once; on paid credits it is still reported.
        install({ [C1]: full, [C2]: full, [C3]: { ...full, credits } });
        expect(await dispatch(g, { resumingAdmittedRun: false, conversation: true })).toBe(false);
        await vi.waitFor(async () => expect(paid(await kinds(g.agentId))).toEqual(["paid_credits"]));
      }, 60_000);
    });

    /**
     * STUDIO-0144: the usage route refuses the setup-token keys; the CLI's own
     * rate_limit_event, kept by the adapter as `claudeRateLimit`, tells the chain
     * and the studio what each run consumed. The reads here fail on purpose.
     */
    describe("with what each run reported", () => {
      const inHours = (hours: number) => new Date(Date.now() + hours * 60 * 60_000).toISOString();
      async function usageRun(f: { companyId: string; agentId: string }, connectionId: string | null, claudeRateLimit: unknown, finishedMinutesAgo = 1,
        status: "succeeded" | "failed" | "timed_out" = "succeeded") {
        const finishedAt = new Date(Date.now() - finishedMinutesAgo * 60_000);
        const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
          status, startedAt: new Date(finishedAt.getTime() - 60_000), finishedAt,
          contextSnapshot: connectionId ? { aiConnection: { provider: "anthropic", connectionId, grantId: G1 } } : {},
          resultJson: claudeRateLimit === undefined ? { summary: "done" } : { summary: "done", claudeRateLimit } }).returning();
        return run!;
      }
      const included = (resetsAt = inHours(40)) => ({ status: "allowed", isUsingOverage: false, overageSeen: false, rateLimitType: "seven_day", resetsAt });
      const onCredits = (resetsAt = inHours(40)) => ({ status: "allowed_warning", isUsingOverage: true, overageSeen: true,
        rateLimitType: "seven_day_overage_included", overageStatus: "allowed", resetsAt });
      const fail = () => install({ [C1]: "fail", [C2]: "fail", [C3]: "fail" });

      it("STUDIO-0201: judges each account for the role's own model", async () => {
        const f = await seed(ultra);
        fail();
        const role = async (model: string) => {
          const { agentId } = await secondRole(f);
          await db.update(agents).set({ adapterConfig: { ...homeClaude, model } }).where(eq(agents.id, agentId));
          return { companyId: f.companyId, agentId };
        };
        const fable = await role("claude-fable-5-2"), otherFable = await role("claude-fable-5-2"), opus = await role("claude-opus-5-6");
        const steps = async () => Promise.all([fable, otherFable, opus].map(async ({ agentId }) =>
          (await planAiFallback(db, await agentOf(agentId), new Date()))!.target));
        const ran = (who: { companyId: string; agentId: string }, model: string, connectionId: string, state: Record<string, unknown>, minutesAgo: number) =>
          usageRun(who, connectionId, { ...state, model }, minutesAgo);
        const refused = async (minutesAgo: number) => {
          const run = await limitRun(fable, { provider: "anthropic", connectionId: C2, grantId: G2 }, "You've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage · your Fable limit resets Dec 25 at 9pm (Africa/Casablanca). Switch to another model to continue.", 50, minutesAgo,
            { claudeRateLimit: { status: "rejected", isUsingOverage: false, rateLimitType: "seven_day_overage_included", resetsAt: inHours(50), model: "claude-fable-5-2" } });
          await db.update(heartbeatRuns).set({ errorCode: "claude_transient_upstream" }).where(eq(heartbeatRuns.id, run.id));
        };
        const openOpus = { ...included(inHours(3)), rateLimitType: "five_hour" };
        expect(await steps()).toEqual([0, 0, 0]);
        await refused(60);
        await ran(fable, "claude-fable-5-2", C1, onCredits(inHours(5)), 50);
        expect(await steps()).toEqual([2, 2, 0]);
        await ran(opus, "claude-opus-5-6", C1, openOpus, 40);
        expect(await steps()).toEqual([2, 2, 0]);
        await ran(fable, "claude-fable-5-2", C1, onCredits(inHours(5)), 30);
        expect(await steps()).toEqual([2, 2, 0]);
        await ran(opus, "claude-opus-5-6", C2, openOpus, 20);
        expect(await steps()).toEqual([2, 2, 0]);
        await refused(10);
        expect(await steps()).toEqual([2, 2, 0]);
        // A limit of the account itself closes it for every model.
        await ran(opus, "claude-opus-5-6", C1, { status: "rejected", isUsingOverage: false, rateLimitType: "five_hour", resetsAt: inHours(2) }, 5);
        expect(await steps()).toEqual([2, 2, 1]);
      }, 60_000);

      it("STUDIO-0204: keeps a step known to be full closed while reads are refused, until a later run finds the account open", async () => {
        const f = await seed(ultra);
        const start = Date.now();
        const target = async (readUsage?: "last_known") => (await planAiFallback(db, await agentOf(f.agentId), new Date(), readUsage ? { readUsage } : {}))!.target;
        await usageRun(f, C1, included(), 60);
        install({ [C1]: { five: 100, week: 100 }, [C2]: { five: 5, week: 5 }, [C3]: { five: 5, week: 5 } });
        expect(await target()).toBe(1);
        shapes = { [C1]: "fail", [C2]: "fail", [C3]: "fail" };
        vi.useFakeTimers({ toFake: ["Date"], now: start + 5 * 60_000 });
        try {
          expect([await target(), await target("last_known")]).toEqual([1, 1]);
          await usageRun(f, C1, included(), 1);
          expect([await target(), await target("last_known")]).toEqual([0, 0]);
        } finally { vi.useRealTimers(); }
      }, 60_000);

      it("leaves a step whose included usage is spent between two runs, and comes back at the time the run gave", async () => {
        const f = await seed(ultra);
        fail();
        // Included usage: the step stays.
        await usageRun(f, C1, included(), 30);
        let plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
        expect(plan).toMatchObject({ current: 0, target: 0 });
        expect(plan!.usageState[0]).toMatchObject({ state: "included", source: "run", errorCode: null });
        // The next run consumed paid credits: the next wake goes to step 2, until included usage comes back.
        const resetsAt = inHours(40);
        await usageRun(f, C1, onCredits(resetsAt), 5);
        plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
        expect(plan).toMatchObject({ current: 0, target: 1 });
        expect(plan!.blockedUntil[0]).toEqual(new Date(resetsAt));
        expect(plan!.usageState[0]).toMatchObject({ state: "paid_credits", until: resetsAt, source: "run" });
        // A run refused at its limit: same, the limit reached.
        const g = await seed(ultra);
        await usageRun(g, C2, { status: "rejected", isUsingOverage: false, resetsAt: inHours(20) });
        await db.update(agents).set({ runtimeConfig: { aiConnection: claudeBinding(C2, G2), aiFallback: { enabled: true, steps: ultra } } }).where(eq(agents.id, g.agentId));
        plan = await planAiFallback(db, await agentOf(g.agentId), new Date());
        expect(plan).toMatchObject({ current: 1, target: 0 });
        // Once the reset passes, the step is free again and the agent goes back up the chain.
        await db.update(heartbeatRuns).set({ resultJson: { claudeRateLimit: onCredits(inHours(-1)) } })
          .where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "succeeded"), sql`${heartbeatRuns.resultJson} -> 'claudeRateLimit' ->> 'isUsingOverage' = 'true'`));
        expect(await planAiFallback(db, await agentOf(f.agentId), new Date())).toMatchObject({ current: 0, target: 0 });
      }, 60_000);

      it("lets a later run on included usage lift the account's older limit, and never passes over the last step", async () => {
        const f = await seed(ultra);
        fail();
        await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48, 60);
        expect(await planAiFallback(db, await agentOf(f.agentId), new Date())).toMatchObject({ target: 1 });
        await usageRun(f, C1, included(), 2);
        expect(await planAiFallback(db, await agentOf(f.agentId), new Date())).toMatchObject({ target: 0 });
        // The studio account, last step, on paid credits: it stays usable.
        const g = await seed(ultra);
        await usageRun(g, C1, onCredits()); await usageRun(g, C2, onCredits()); await usageRun(g, C3, onCredits());
        const plan = await planAiFallback(db, await agentOf(g.agentId), new Date());
        expect(plan).toMatchObject({ target: 2 });
        expect(plan!.blockedUntil[2]).toBeNull();
      }, 60_000);

      it("keeps today's behaviour when the latest run has no event or an unknown shape", async () => {
        const f = await seed(ultra);
        fail();
        await usageRun(f, C1, onCredits(), 30);
        await usageRun(f, C1, undefined, 5);
        let plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
        expect(plan).toMatchObject({ current: 0, target: 0 });
        expect(plan!.usageState[0]).toMatchObject({ state: "unknown", source: "usage_read" });
        await usageRun(f, C1, { state: "paid", isUsingOverage: true }, 1);
        plan = await planAiFallback(db, await agentOf(f.agentId), new Date());
        expect(plan).toMatchObject({ current: 0, target: 0 });
        // The last step's paid credits are told by the run itself, not by the read-based alert.
        const h = await seed(ultra);
        await db.update(agents).set({ runtimeConfig: { aiConnection: claudeBinding(C3, G3), aiFallback: { enabled: true, steps: ultra } } }).where(eq(agents.id, h.agentId));
        await usageRun(h, C1, onCredits()); await usageRun(h, C2, onCredits()); await usageRun(h, C3, onCredits());
        const deps = { setRunStatusIfRunning: vi.fn(), setWakeupStatus: vi.fn(), appendRunEvent: vi.fn(), scheduleBoundedRetryForRun: vi.fn(),
          releaseIssueExecutionAndPromote: vi.fn(), finalizeAgentStatus: vi.fn() };
        const [next] = await db.insert(heartbeatRuns).values({ companyId: h.companyId, agentId: h.agentId, status: "running",
          invocationSource: "automation", triggerDetail: "system", contextSnapshot: {} }).returning();
        expect(await createProviderLimitWait(db, deps as never).deferRunForProviderLimit(next!, await agentOf(h.agentId), { resumingAdmittedRun: false, conversation: false })).toBe(false);
        expect((await fallbackActivity(h.agentId)).map(entry => entry.kind)).toEqual([]);
      }, 60_000);

      it("records one paid_credits_run per streak, for any agent on a Claude account, and nothing on included usage", async () => {
        const f = await seed(ultra);
        const [application] = await db.insert(toolApplications).values({ companyId: f.companyId, applicationKey: `anthropic-${randomUUID()}`,
          name: "Anthropic", type: "mcp_http", status: "active" }).returning();
        const [studio] = await db.insert(toolConnections).values({ companyId: f.companyId, applicationId: application!.id, name: "Studio Anthropic",
          uid: `studio-${randomUUID()}`, transport: "mcp_remote", status: "active", enabled: true }).returning();
        const steps = [ultra[0], ultra[1], { ...ultra[2], connectionId: studio!.id }];
        await db.update(agents).set({ runtimeConfig: { aiConnection: claudeBinding(studio!.id, G3), aiFallback: { enabled: true, steps } } }).where(eq(agents.id, f.agentId));
        const agent = await agentOf(f.agentId);
        const kinds = async (agentId: string) => (await fallbackActivity(agentId)).map(entry => entry.kind);
        // Included usage: nothing.
        expect(await recordPaidCreditsRun(db, agent, await usageRun(f, studio!.id, included(), 50), new Date())).toBe(false);
        // The first run on paid credits: one record, with what the Notifier needs.
        const resetsAt = inHours(40);
        const first = await usageRun(f, studio!.id, onCredits(resetsAt), 40);
        expect(await recordPaidCreditsRun(db, agent, first, new Date())).toBe(true);
        expect((await fallbackActivity(f.agentId)).at(-1)).toEqual({
          kind: "paid_credits_run", step: 3, model: "claude-opus-5-5", lastStep: true, agentName: "Dev Unity",
          checkedAt: (first.finishedAt ?? first.updatedAt).toISOString(), errorCode: null, stepLabel: "Claude du studio",
          recordedAt: expect.any(String), usageState: "paid_credits", includedAgainAt: resetsAt,
          runId: first.id, connectionName: "Studio Anthropic", usingPaidCreditsAtEnd: true,
          rateLimitType: "seven_day_overage_included", overageStatus: "allowed",
        });
        // The streak goes on: no second record. A run back on included usage ends it; the next paid run is recorded again.
        expect(await recordPaidCreditsRun(db, agent, await usageRun(f, studio!.id, onCredits(resetsAt), 30), new Date())).toBe(false);
        expect(await recordPaidCreditsRun(db, agent, await usageRun(f, studio!.id, included(), 20), new Date())).toBe(false);
        // Paid credits seen earlier in a run that ended on included usage still count.
        expect(await recordPaidCreditsRun(db, agent, await usageRun(f, studio!.id, { ...included(), overageSeen: true }, 10), new Date())).toBe(true);
        expect((await fallbackActivity(f.agentId)).at(-1)).toMatchObject({ usingPaidCreditsAtEnd: false, usageState: "included" });
        // No event, an unknown shape, or a run still running: nothing.
        expect(await recordPaidCreditsRun(db, agent, await usageRun(f, studio!.id, undefined, 5), new Date())).toBe(false);
        expect(await recordPaidCreditsRun(db, agent, await usageRun(f, studio!.id, { isUsingOverage: true }, 4), new Date())).toBe(false);
        expect(await recordPaidCreditsRun(db, agent, { ...(await usageRun(f, studio!.id, onCredits(), 3)), status: "running" }, new Date())).toBe(false);
        expect(await kinds(f.agentId)).toEqual(["paid_credits_run", "paid_credits_run"]);
        // An agent without a chain, on the same account: recorded too, without a step.
        const solo = randomUUID();
        await db.insert(agents).values({ id: solo, companyId: f.companyId, name: "Quest Writer", adapterType: "claude_local", status: "idle",
          adapterConfig: homeClaude, runtimeConfig: { aiConnection: claudeBinding(studio!.id, G3) } });
        expect(await recordPaidCreditsRun(db, await agentOf(solo), await usageRun({ companyId: f.companyId, agentId: solo }, studio!.id, onCredits()), new Date())).toBe(true);
        expect((await fallbackActivity(solo)).at(-1)).toMatchObject({ kind: "paid_credits_run", agentName: "Quest Writer", connectionName: "Studio Anthropic",
          step: null, stepLabel: null, lastStep: null });
        // No account id, grant or address in any of these records.
        const written = JSON.stringify([...(await fallbackActivity(f.agentId)), ...(await fallbackActivity(solo))]);
        for (const secret of [studio!.id, C1, C2, G1, G2, G3, "@"]) expect(written).not.toContain(secret);
      }, 60_000);
    });

    it("keeps studio.42's behaviour when the read fails or answers oddly, with one trace line and no token", async () => {
      const warn = vi.spyOn(logger, "warn");
      try {
        const f = await seed(ultra);
        await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, "You've hit your weekly limit · resets Dec 8 at 6am", 48, 10);
        install({ [C1]: "fail", [C2]: "odd", [C3]: { five: 0, week: 0 } });
        for (let i = 0; i < 3; i++) expect(await planAiFallback(db, await agentOf(f.agentId), new Date())).toMatchObject({ current: 0, target: 1 });
        const traceLines = () => warn.mock.calls.filter(call => String(call[1]).startsWith("AI fallback usage read"));
        // One line per account read, not per plan; the line is written beside the read, so it may come just after.
        await vi.waitFor(() => expect(traceLines()).toHaveLength(2));
        const traces = traceLines();
        expect(traces.map(call => call[0])).toEqual(expect.arrayContaining([
          expect.objectContaining({ status: "unavailable", errorCode: "credential_unreadable" }),
        ]));
        // The account is named by the studio's label, never by an id.
        for (const trace of traces) expect(trace[0]).toHaveProperty("connectionName");
        expect(JSON.stringify(traces)).not.toContain(C1);
        expect(JSON.stringify(traces)).not.toContain(C2);
        expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
        // Showing the chain reads nothing and gives each step its last read.
        const before = calls.length;
        const shown = describeAiFallbackUsage(await agentOf(f.agentId), new Date());
        expect(calls).toHaveLength(before);
        expect(shown.map(step => [step.index, step.read?.status, step.read?.state, step.last])).toEqual([
          [0, "unavailable", null, false], [1, "ok", null, false], [2, "ok", "free", true],
        ]);
        expect(JSON.stringify(shown)).not.toContain(SECRET);
      } finally {
        warn.mockRestore();
      }
    }, 60_000);
  });
});
