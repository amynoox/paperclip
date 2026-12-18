import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agentConfigRevisions, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  aiFallbackChainSchema, aiFallbackHasUsableStep, applyAiFallbackStep, classifyUsageLimit, earliestChainReset, planAiFallback,
} from "../services/ai-fallback-chain.js";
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
  });

  it("refuses a chain with one step, a repeated step or two Codex steps", () => {
    const c1 = { engine: "claude", connectionId: randomUUID(), grantId: randomUUID() } as const;
    expect(aiFallbackChainSchema.safeParse({ enabled: true, steps: [c1] }).success).toBe(false);
    expect(aiFallbackChainSchema.safeParse({ enabled: true, steps: [c1, c1] }).success).toBe(false);
    expect(aiFallbackChainSchema.safeParse({ enabled: true, steps: [c1, { engine: "codex" }, { engine: "codex", model: "x" }] }).success).toBe(false);
    expect(aiFallbackChainSchema.safeParse({ enabled: true, steps: [c1, { ...c1, model: "claude-opus-5-5" }, { engine: "codex" }] }).success).toBe(true);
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

  const runOf = async (f: { companyId: string; agentId: string }) => (await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
    status: "running", invocationSource: "automation", triggerDetail: "system", contextSnapshot: {} }).returning())[0]!.id;
  const agentOf = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!;
  const fallbackActivity = async (agentId: string) => (await db.select().from(activityLog)
    .where(and(eq(activityLog.entityId, agentId), eq(activityLog.action, "agent.updated"))))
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
    const f = await seed(defaultSteps);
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
    await limitRun(f, { provider: "openai", connectionId: OPENAI }, "You’ve hit your usage limit. Try again at Dec 6th, 2026 7:27 PM.", 20, 3);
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
    const retryOf = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId)))[0];
    const weekly = "You've hit your weekly limit · resets Dec 8 at 6am";
    let failed = await limitRun(f, { provider: "anthropic", connectionId: C1, grantId: G1 }, weekly, 40, 3);
    const next: Array<[Record<string, unknown>, number, string]> = [
      [{ provider: "anthropic", connectionId: C2, grantId: G2 }, 30, weekly],
      [{ provider: "anthropic", connectionId: C3, grantId: G3 }, 20, weekly],
      [{ provider: "openai", connectionId: OPENAI }, 10, "You’ve hit your usage limit. Try again later."],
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
});
