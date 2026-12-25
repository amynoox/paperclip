import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentConfigRevisions, agents, agentWakeupRequests, aiProviderDefaults, authUsers, companies, companyMemberships, connectionGrants, createDb, heartbeatRuns, issueComments, issues, issueThreadInteractions,
  toolApplications, toolConnectionInstalls, toolConnections,
} from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import * as aiRuntime from "../services/ai-connection-runtime.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { aiFallbackLimitBlock, applyAiFallbackOnSave, applyAiFallbackStep, describeAiChainNow, describeAiFallbackUsageFor, planAiFallback, recordAiFallbackChainFull, recordAiFallbackPaidCredits, recordPaidCreditsRun, settleAiChainOnSave } from "../services/ai-fallback-chain.js";
import { forgetAccountUsage, readAccountUsage, setAiFallbackUsageProbeForTests } from "../services/ai-fallback-usage.js";
import { CONVERSATION_CONTINUATION_POLICY } from "../services/conversation-continuation.js";
import * as heldAccounts from "../services/held-account-notifications.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recheckHeldAccounts, standingAiLimit } from "../services/heartbeat/held-account-recheck.js";
import { heldCardSendableAt } from "../services/heartbeat/held-cards.js";
import { createProviderLimitWait, moveRetryAt, releaseProviderLimitWaits } from "../services/heartbeat/provider-limit-wait.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

/**
 * STUDIO-0204: work held because every account of a role's chain is out of
 * allowance is judged again when an account changes, and starts on its own when
 * one can be used. No provider is called: the test says what each account has.
 */
const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
const HOUR = 3_600_000;
const LIMIT = "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits";
const OWN = { provider: "openai", method: "subscription", mode: "responsible_user" } as const;
type Account = { connectionId: string; grantId: string };

describePostgres("held work when an AI account changes", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  /** By connection: percent used, and whether credits are left. An account not listed cannot be read. */
  const usage = new Map<string, { used: number; credits?: boolean }>();
  const reads: string[] = [];

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("held-accounts-");
    db = createDb(temporary.connectionString);
  }, 60_000);
  afterEach(async () => {
    // Each pass looks at every company: a test never leaves held work to the next.
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.status, "scheduled_retry"));
    await db.update(issueThreadInteractions).set({ status: "expired" }).where(eq(issueThreadInteractions.status, "pending"));
  });
  afterAll(async () => {
    setAiFallbackUsageProbeForTests();
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seed(options: { chain?: boolean } = {}) {
    usage.clear();
    reads.length = 0;
    setAiFallbackUsageProbeForTests(async (_db, { connectionId }) => {
      reads.push(connectionId);
      const known = usage.get(connectionId);
      if (!known) return { status: "unavailable", errorCode: "rate_limited", checkedAt: new Date().toISOString(), limits: [] } as never;
      return { status: "ok", checkedAt: new Date().toISOString(), overage: known.credits === undefined ? null : { enabled: known.credits, available: known.credits },
        limits: [{ id: "codex.primary_window", label: "Codex", scope: null, usedPercent: known.used, resetsAt: new Date(Date.now() + 50 * HOUR).toISOString() }] } as never;
    });
    const companyId = randomUUID(), userId = `owner-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Accounts fixture", issuePrefix: `A${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    const [application] = await db.insert(toolApplications).values({ companyId, applicationKey: `openai-${companyId}`, name: "OpenAI", type: "rest_api" }).returning();
    const account = async (name: string, kind: "user" | "organization", install = true): Promise<Account> => {
      const connectionId = randomUUID(), grantId = randomUUID();
      await db.insert(toolConnections).values({ id: connectionId, companyId, applicationId: application!.id, name, uid: `openai-${connectionId}`,
        connectionPurpose: "ai", transport: "runtime_auth", authKind: "oauth", status: "active", healthStatus: "ok", enabled: true,
        config: { ai: { provider: "openai", method: "subscription" }, aiIsolatedSubscription: true } });
      await db.insert(connectionGrants).values({ id: grantId, companyId, connectionId, kind, status: "active", subjectUserId: kind === "user" ? userId : null });
      if (install) await db.insert(toolConnectionInstalls).values({ companyId, connectionId, targetType: "company", targetId: companyId });
      return { connectionId, grantId };
    };
    const shared = await account("Studio", "organization"), before = await account("Before", "user"), after = await account("After", "user");
    usage.set(shared.connectionId, { used: 100 });
    usage.set(before.connectionId, { used: 100 });
    usage.set(after.connectionId, { used: 10 });
    const choose = (chosen: Account) => aiConnectionService(db).setDefault(companyId, userId, chosen.grantId);
    await db.insert(aiProviderDefaults).values({ companyId, userId, provider: "openai", grantId: before.grantId });
    const role = async () => {
      const agentId = randomUUID();
      await db.insert(agents).values({ id: agentId, companyId, name: "Role", adapterType: "codex_local", status: "idle", adapterConfig: { model: "gpt-test" },
        runtimeConfig: { aiConnection: OWN, aiFallback: { enabled: options.chain !== false, steps: [{ engine: "codex", ...shared }, { engine: "codex" }] } } });
      return agentId;
    };
    const agentOf = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!;
    /** The run of the role that stopped on this account. */
    const stop = async (agentId: string, on: Account, finishedAt = new Date(Date.now() - 60_000)) => (await db.insert(heartbeatRuns).values({ companyId, agentId,
      responsibleUserId: userId, invocationSource: "automation", triggerDetail: "system", status: "failed", errorCode: "provider_quota", error: LIMIT,
      startedAt: new Date(finishedAt.getTime() - 60_000), finishedAt, contextSnapshot: { aiConnection: { ...OWN, ...on } },
      resultJson: { errorFamily: "provider_quota", retryNotBefore: new Date(Date.now() + 48 * HOUR).toISOString() } }).returning())[0]!;
    /** The run that was held because every step was full. */
    const wait = async (agentId: string, limit: Record<string, unknown> = { aiFallbackChainFull: true, grantId: null }) => (await db.insert(heartbeatRuns).values({ companyId, agentId,
      responsibleUserId: userId, invocationSource: "automation", triggerDetail: "system", status: "cancelled", errorCode: "provider_limit_wait",
      finishedAt: new Date(), contextSnapshot: {}, resultJson: { providerLimitWait: { resetAt: new Date(Date.now() + 48 * HOUR).toISOString(), ...limit } } }).returning())[0]!;
    const hold = async (parent: typeof heartbeatRuns.$inferSelect, contextSnapshot: Record<string, unknown> = {}) => (await db.insert(heartbeatRuns).values({
      companyId, agentId: parent.agentId, responsibleUserId: userId, invocationSource: "automation", triggerDetail: "system", status: "scheduled_retry",
      retryOfRunId: parent.id, scheduledRetryReason: "ai_connection_pool_wait", scheduledRetryAt: new Date(Date.now() + 48 * HOUR), contextSnapshot }).returning())[0]!;
    const runOf = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
    /** What a running server does with the retry once it is due: false when it starts work. */
    const starts = async (runId: string) => {
      const [run] = await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId)).returning();
      const scheduleBoundedRetryForRun = vi.fn(async () => ({ outcome: "scheduled" }));
      const dispatch = createProviderLimitWait(db, {
        setRunStatusIfRunning: vi.fn(async () => ({ updated: true, run: { ...run, status: "cancelled" } })), setWakeupStatus: vi.fn(async () => undefined),
        appendRunEvent: vi.fn(async () => undefined), scheduleBoundedRetryForRun, releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
        finalizeAgentStatus: vi.fn(async () => undefined),
      } as never);
      return !await dispatch.deferRunForProviderLimit(run!, await agentOf(run!.agentId), { resumingAdmittedRun: false, conversation: false });
    };
    return { companyId, userId, shared, before, after, account, choose, role, agentOf, stop, wait, hold, runOf, starts };
  }
  const isDue = (run: { scheduledRetryAt: Date | null }) => run.scheduledRetryAt!.getTime() <= Date.now();

  it("as in production: ten retries held, another default chosen, all ten start and none is held again", async () => {
    const f = await seed();
    const held: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const agentId = await f.role();
      const stopped = await f.stop(agentId, f.before);
      held.push((await f.hold(index % 2 ? stopped : await f.wait(agentId))).id);
    }
    // Both accounts are full: nothing moves, and each is read once for the ten roles.
    expect((await recheckHeldAccounts(db)).released).toEqual([]);
    expect([...reads].sort()).toEqual([f.shared.connectionId, f.before.connectionId].sort());
    await f.choose(f.after);
    expect((await recheckHeldAccounts(db)).released.sort()).toEqual([...held].sort());
    for (const runId of held) {
      expect(isDue(await f.runOf(runId))).toBe(true);
      expect(await f.starts(runId)).toBe(true);
    }
    expect((await recheckHeldAccounts(db))).toEqual({ released: [], nextAt: null });
  }, 60_000);

  /** A running server with a Codex engine that only finishes the task, or ends as the test says: the queue, the start and the choice of the account are the real ones. */
  async function withServer(play: (heartbeat: ReturnType<typeof heartbeatService>, started: string[]) => Promise<void>,
    ends?: (issueId: string, starts: number) => Promise<Record<string, unknown> | void>) {
    const heartbeat = heartbeatService(db);
    const started: string[] = [];
    registerServerAdapter({ type: "codex_local", supportsLocalAgentJwt: false,
      execute: async (input) => {
        started.push(input.agent.id);
        if (ends) return { exitCode: 0, signal: null, timedOut: false, resultJson: {}, ...await ends(String(input.context.issueId), started.length) } as never;
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType: "codex_local", status: "pass", checks: [], testedAt: new Date().toISOString() }) });
    // The account is chosen as for any run; only its credential is not delivered.
    vi.spyOn(aiRuntime, "prepareManagedAiRuntime").mockImplementation(async (database, input) => {
      const { attribution, connection } = await aiConnectionService(database).select({ ...input, userId: input.responsibleUserId, model: input.config.model });
      return { config: input.config, attribution, accountName: connection.name, identity: "fixture", sessionIdentity: "fixture", cleanup: async () => undefined } as never;
    });
    try {
      await play(heartbeat, started);
    } finally {
      await heartbeat.drainActiveRunExecutions();
      unregisterServerAdapter("codex_local");
      vi.restoreAllMocks();
    }
  }

  it("as a running server plays it: ten tasks stopped on the limit all run on the new default, and none waits again", () => withServer(async (heartbeat, started) => {
    const f = await seed();
    for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
    const roles: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const agentId = await f.role(), issueId = randomUUID();
      const stopped = await f.stop(agentId, f.before);
      await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: `Task ${index}`, status: "in_progress", assigneeAgentId: agentId,
        responsibleUserId: f.userId, issueNumber: index + 1, executionRunId: stopped.id, executionLockedAt: new Date() });
      await db.update(heartbeatRuns).set({ scopeKind: "issue", issueId, contextSnapshot: { ...stopped.contextSnapshot, issueId, taskId: issueId },
        resultJson: { ...stopped.resultJson, conversationContinuation: CONVERSATION_CONTINUATION_POLICY } }).where(eq(heartbeatRuns.id, stopped.id));
      expect(await heartbeat.scheduleBoundedRetry(stopped.id)).toMatchObject({ outcome: "scheduled" });
      roles.push(agentId);
    }
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    const held = (await runs()).filter(run => run.status === "scheduled_retry");
    expect(held).toHaveLength(10);
    for (const run of held) expect(run.scheduledRetryAt!.getTime()).toBeGreaterThan(Date.now() + 40 * HOUR);
    expect((await recheckHeldAccounts(db)).released).toEqual([]);

    await f.choose(f.after);
    expect((await recheckHeldAccounts(db)).released.sort()).toEqual(held.map(run => run.id).sort());
    await heartbeat.promoteDueScheduledRetries();
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect([...started].sort()).toEqual([...roles].sort());
    const after = await runs();
    for (const { id } of held) {
      const run = after.find(row => row.id === id)!;
      expect(run.status, run.error ?? undefined).toBe("succeeded");
      expect(run.contextSnapshot?.aiConnection).toMatchObject(f.after);
    }
    expect(after.filter(run => run.status === "scheduled_retry" || run.errorCode === "provider_limit_wait")).toEqual([]);
  }), 120_000);

  describe("a card addressed to a role on another role's task (STUDIO-0205)", () => {
    const limitStop = () => ({ exitCode: 1, errorMessage: LIMIT, errorCode: "provider_quota", errorFamily: "provider_quota",
      retryNotBefore: new Date(Date.now() + 48 * HOUR).toISOString() });
    type Server = ReturnType<typeof heartbeatService>;
    async function ask(f: Awaited<ReturnType<typeof seed>>, heartbeat: Server, options: { ownTask?: boolean; called?: string; number?: number } = {}) {
      const called = options.called ?? await f.role(), asking = await f.role(), issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Task of another role", status: "in_progress",
        assigneeAgentId: options.ownTask ? called : asking, responsibleUserId: f.userId, issueNumber: options.number ?? 1 });
      const [card] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId, kind: "ask_user_questions", status: "pending",
        addresseeAgentId: called, createdByAgentId: asking, continuationPolicy: "wake_assignee",
        payload: { version: 1, questions: [{ id: "q", prompt: "?", selectionMode: "single", options: [{ id: "a", label: "A" }] }] } } as never).returning();
      const named = { issueId, interactionId: card!.id, interactionKind: "ask_user_questions" };
      const runs = async () => (await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, called))))
        .filter(run => run.contextSnapshot?.interactionId === card!.id).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      const settle = async () => { await heartbeat.resumeQueuedRuns(); await heartbeat.drainActiveRunExecutions(); };
      const pass = async () => { const done = await recheckHeldAccounts(db, { wake: heartbeat.wakeup }); await settle(); return done; };
      const send = async () => {
        await heartbeat.wakeup(called, { source: "automation", triggerDetail: "system", reason: "interaction_pending", payload: { ...named, mutation: "interaction" },
          requestedByActorType: "agent", requestedByActorId: asking, contextSnapshot: { ...named, taskId: issueId, wakeReason: "interaction_pending", source: "issue.interaction.created" } });
        await settle();
      };
      return { called, asking, issueId, card: card!, runs, settle, pass, send };
    }
    let ending: () => Promise<Record<string, unknown> | undefined> = async () => undefined;
    const replays = async (companyId: string) => (await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId),
      eq(activityLog.action, "issue.thread_interaction_wake_replayed"))));

    it("is sent again once an account can be used, and only then", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const q = await ask(f, heartbeat);
      await f.stop(q.called, f.before);
      const announced = vi.spyOn(heldAccounts, "notifyHeldAccountRecheck");
      await q.send();
      expect(started).toEqual([]);
      expect(announced).toHaveBeenCalledWith(expect.anything(), { companyId: f.companyId });
      expect(await q.runs()).toMatchObject([{ status: "cancelled", errorCode: "provider_limit_wait" }]);
      // Every account is still full: the card waits, and the accounts are looked at again.
      const waiting = await q.pass();
      expect(waiting.nextAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
      expect(await q.runs()).toHaveLength(1);
      await f.choose(f.after);
      await q.pass();
      expect(started).toEqual([q.called]);
      const [, second, ...more] = await q.runs();
      expect(more).toEqual([]);
      expect(second).toMatchObject({ status: "succeeded", contextSnapshot: { aiConnection: f.after, wakeReason: "interaction_pending" } });
      expect(await replays(f.companyId)).toHaveLength(1);
      // Read by its addressee, the card is the business of the relaunch and of the manager.
      expect((await q.pass()).nextAt).toBeNull();
      expect(started).toEqual([q.called]);
    }, async () => undefined), 120_000);

    it("is sent again after a limit met while the role worked, and does not loop when the next account stops as well", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      usage.set(f.before.connectionId, { used: 10 });
      const q = await ask(f, heartbeat);
      await q.send();
      expect(await q.runs()).toMatchObject([{ status: "failed", errorCode: "provider_quota" }]);
      await f.choose(f.after);
      await q.pass();
      expect(started).toHaveLength(2);
      // The second start stopped too: whatever the accounts read, the card is not sent again at once.
      await f.choose(await f.account("One more", "user").then(account => (usage.set(account.connectionId, { used: 1 }), account)));
      const spaced = await q.pass();
      expect(started).toHaveLength(2);
      expect(spaced.nextAt).toBeGreaterThan(Date.now());
      expect(spaced.nextAt).toBeLessThanOrEqual(Date.now() + 2 * 60_000);
    }, async () => limitStop()), 120_000);

    const requests = (f: { companyId: string }, card: { id: string }) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))
      .then(rows => rows.filter(row => row.payload?.interactionId === card.id));

    it("is looked at again at once when the pass comes before the end of its request is written", () => withServer(async (heartbeat) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const q = await ask(f, heartbeat);
      await f.stop(q.called, f.before);
      await q.send();
      const [request] = await requests(f, q.card);
      await db.update(agentWakeupRequests).set({ status: "claimed" }).where(eq(agentWakeupRequests.id, request!.id));
      await f.choose(f.after);
      expect((await q.pass()).nextAt).toBeLessThanOrEqual(Date.now() + 2_000);
      expect(await q.runs()).toHaveLength(1);
      await db.update(agentWakeupRequests).set({ status: "cancelled" }).where(eq(agentWakeupRequests.id, request!.id));
      await q.pass();
      expect(await q.runs()).toHaveLength(2);
    }, async () => undefined), 120_000);

    it("stays known, and is not said to be sent, when its request is refused for another reason", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const q = await ask(f, heartbeat);
      await f.stop(q.called, f.before);
      await q.send();
      const { runtimeConfig } = await f.agentOf(q.called);
      await db.update(agents).set({ runtimeConfig: { ...runtimeConfig, heartbeat: { wakeOnDemand: false } } }).where(eq(agents.id, q.called));
      await f.choose(f.after);
      for (let round = 0; round < 2; round += 1) {
        const { nextAt } = await q.pass();
        expect(nextAt).toBeGreaterThan(Date.now());
        expect(nextAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
      }
      expect(await replays(f.companyId)).toEqual([]);
      const sent = await requests(f, q.card);
      expect(sent).toHaveLength(2);
      await db.update(agents).set({ runtimeConfig }).where(eq(agents.id, q.called));
      await db.update(agentWakeupRequests).set({ requestedAt: new Date(Date.now() - 16 * 60_000) }).where(eq(agentWakeupRequests.status, "skipped"));
      await q.pass();
      expect(started).toEqual([q.called]);
    }, async () => undefined), 120_000);

    it("does not start all the cards left by a long limit together", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const called = await f.role(), cards = [];
      await f.stop(called, f.before);
      for (let number = 1; number <= 5; number += 1) cards.push(await ask(f, heartbeat, { called, number }));
      for (const card of cards) await card.send();
      await f.choose(f.after);
      for (const count of [2, 4, 5]) {
        const { nextAt } = await cards[0]!.pass();
        expect(started).toHaveLength(count);
        if (count < 5) expect(nextAt).toBeLessThanOrEqual(Date.now() + 2 * 60_000);
      }
    }, async () => undefined), 120_000);

    it("is found again when the task was the role's own and went to another role while the retry waited", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const q = await ask(f, heartbeat, { ownTask: true });
      await f.stop(q.called, f.before);
      await q.send();
      await db.update(issues).set({ assigneeAgentId: q.asking, executionRunId: null, executionLockedAt: null }).where(eq(issues.id, q.issueId));
      await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "issue_reassigned", finishedAt: new Date() })
        .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.status, "scheduled_retry")));
      await db.update(agentWakeupRequests).set({ status: "cancelled", requestedAt: new Date(Date.now() - 16 * 60_000) }).where(eq(agentWakeupRequests.companyId, f.companyId));
      await f.choose(f.after);
      await q.pass();
      expect(started).toEqual([q.called]);
    }, async () => undefined), 120_000);

    it("starts again at once after a limit met while it worked, when the role may", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      usage.set(f.before.connectionId, { used: 10 });
      const q = await ask(f, heartbeat);
      ending = async () => { if (started.length > 1) return undefined; await f.choose(f.after); return limitStop(); };
      await q.send();
      expect((await q.runs()).map(run => run.status)).toEqual(["failed"]);
      await q.pass();
      expect((await q.runs()).map(run => run.status)).toEqual(["failed", "succeeded"]);
    }, async () => ending()), 120_000);

    it("goes after a comment its role is called by on the same task, and drops nothing", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const q = await ask(f, heartbeat);
      await f.stop(q.called, f.before);
      await q.send();
      const commentId = randomUUID();
      await db.insert(issueComments).values({ id: commentId, companyId: f.companyId, issueId: q.issueId, authorType: "user", authorUserId: f.userId, body: "Please look at this." });
      await heartbeat.wakeup(q.called, { source: "automation", triggerDetail: "system", reason: "issue_commented", payload: { issueId: q.issueId, commentId },
        requestedByActorType: "user", requestedByActorId: f.userId, contextSnapshot: { issueId: q.issueId, taskId: q.issueId, commentId, wakeCommentId: commentId, wakeReason: "issue_commented", source: "issue.comment" } });
      await q.settle();
      const comments = async () => (await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, q.called))))
        .filter(run => run.contextSnapshot?.wakeCommentId === commentId).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map(run => run.status);
      expect(await comments()).toEqual(["cancelled", "scheduled_retry"]);
      await f.choose(f.after);
      const { released, nextAt } = await recheckHeldAccounts(db, { wake: heartbeat.wakeup });
      expect(released).toHaveLength(1);
      expect(nextAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
      expect(await comments()).toEqual(["cancelled", "scheduled_retry"]);
      await heartbeat.promoteDueScheduledRetries();
      await q.settle();
      expect(await comments()).toEqual(["cancelled", "succeeded"]);
      expect(await q.runs()).toHaveLength(1);
      await q.pass();
      expect((await q.runs()).map(run => run.status)).toEqual(["cancelled", "succeeded"]);
      expect(started).toEqual([q.called, q.called]);
    }, async () => undefined), 120_000);

    it("does not wait for the retry of a role that has lost the task", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const q = await ask(f, heartbeat);
      await f.stop(q.called, f.before);
      await q.send();
      const left = await f.hold(await f.stop(q.asking, f.before));
      await db.update(heartbeatRuns).set({ contextSnapshot: { ...left.contextSnapshot, issueId: q.issueId, taskId: q.issueId }, scheduledRetryAt: new Date(Date.now() + 100 * HOUR) })
        .where(eq(heartbeatRuns.id, left.id));
      await db.update(agents).set({ runtimeConfig: {} }).where(eq(agents.id, q.asking)); // it follows no chain: its retry keeps its date
      await db.update(issues).set({ assigneeAgentId: null, assigneeUserId: f.userId }).where(eq(issues.id, q.issueId));
      await f.choose(f.after);
      await q.pass();
      expect(started).toEqual([q.called]);
      expect((await q.runs()).map(run => run.status)).toEqual(["cancelled", "succeeded"]);
    }, async () => undefined), 120_000);

    it("is announced again when its new run is dropped by a wake of the task's own role", () => withServer(async (heartbeat) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const q = await ask(f, heartbeat);
      await f.stop(q.called, f.before);
      await q.send();
      await f.choose(f.after);
      await recheckHeldAccounts(db, { wake: heartbeat.wakeup });
      const [, again] = await q.runs();
      // Its role has no place free: the run waits its turn when the task's own role is woken.
      await db.update(heartbeatRuns).set({ status: "queued", startedAt: null, finishedAt: null }).where(eq(heartbeatRuns.id, again!.id));
      await db.update(issues).set({ executionRunId: again!.id, executionLockedAt: new Date() }).where(eq(issues.id, q.issueId));
      const announced = vi.spyOn(heldAccounts, "notifyDroppedCardRun");
      await heartbeat.wakeup(q.asking, { source: "automation", triggerDetail: "system", reason: "issue_assigned", payload: { issueId: q.issueId },
        requestedByActorType: "user", requestedByActorId: f.userId, contextSnapshot: { issueId: q.issueId, taskId: q.issueId, wakeReason: "issue_assigned", source: "issue.update" } });
      expect(announced).toHaveBeenCalled();
      expect((await q.runs())[1]).toMatchObject({ status: "cancelled", errorCode: "lock_released_on_reassignment" });
      expect((await recheckHeldAccounts(db, { wake: heartbeat.wakeup })).nextAt).toBeGreaterThan(Date.now());
    }, async () => undefined), 120_000);

    it("does not keep the other questions of its role waiting when it cannot be sent", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const called = await f.role(), cards = [await ask(f, heartbeat, { called, number: 1 }), await ask(f, heartbeat, { called, number: 2 })];
      await f.stop(called, f.before);
      for (const card of cards) await card.send();
      await f.choose(f.after);
      const refused = cards[1]!.card.id;
      const wake: Server["wakeup"] = async (agentId, options) => {
        if (options?.payload?.interactionId === refused) throw new Error("refused");
        return heartbeat.wakeup(agentId, options);
      };
      expect((await recheckHeldAccounts(db, { wake })).nextAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
      await cards[0]!.settle();
      expect(started).toEqual([called]);
    }, async () => undefined), 120_000);

    it("waits for the host's own sign-in, which the chain does not choose, after one more start", () => {
      const now = Date.now(), reset = now + 5 * HOUR;
      const held = (replays: number, limit: Record<string, unknown>) => ({ request: null, run: { status: "cancelled", errorCode: "provider_limit_wait", createdAt: new Date(now - 20_000), finishedAt: new Date(now - 10_000),
        contextSnapshot: { heldCardReplays: replays }, resultJson: { providerLimitWait: { resetAt: new Date(reset).toISOString(), grantId: null, ...limit } } } }) as never;
      expect(heldCardSendableAt(held(0, {}), true, now)).toBe(0);
      expect(heldCardSendableAt(held(1, {}), true, now)).toBe(reset);
      expect(heldCardSendableAt(held(1, { aiFallbackChainFull: true }), true, now)).toBe(now - 10_000 + 2 * 60_000);
    });

    it("starts at once on the next step when only the first one is full", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      usage.set(f.shared.connectionId, { used: 5 });
      const q = await ask(f, heartbeat);
      await f.stop(q.called, f.before);
      await q.send();
      for (let round = 0; round < 3 && started.length === 0; round += 1) await q.pass();
      expect(started).toEqual([q.called]);
      expect((await q.runs()).at(-1)).toMatchObject({ status: "succeeded", contextSnapshot: { aiConnection: f.shared } });
    }, async () => undefined), 120_000);

    it.each(["answered", "closed task", "paused role", "task given to the role", "read since"])("is not sent again: %s", (what) => withServer(async (heartbeat, started) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const q = await ask(f, heartbeat);
      await f.stop(q.called, f.before);
      await q.send();
      if (what === "answered") await db.update(issueThreadInteractions).set({ status: "answered", resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, q.card.id));
      if (what === "closed task") await db.update(issues).set({ status: "done" }).where(eq(issues.id, q.issueId));
      if (what === "task given to the role") await db.update(issues).set({ assigneeAgentId: q.called }).where(eq(issues.id, q.issueId));
      if (what === "read since") await db.update(agentWakeupRequests).set({ status: "completed", requestedAt: new Date() }).where(eq(agentWakeupRequests.companyId, f.companyId));
      if (what === "paused role") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, q.called));
      await f.choose(f.after);
      await q.pass();
      expect(started).toEqual([]);
      expect(await q.runs()).toHaveLength(1);
      expect(await replays(f.companyId)).toEqual([]);
    }, async () => undefined), 120_000);

    it("keeps its retry, and is not sent twice, when the task is the role's own", () => withServer(async (heartbeat, started) => {
      const f = await seed();
      for (const account of [f.shared, f.before]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      const q = await ask(f, heartbeat, { ownTask: true });
      await f.stop(q.called, f.before);
      await q.send();
      expect((await q.runs()).map(run => run.status)).toEqual(["cancelled", "scheduled_retry"]);
      await f.choose(f.after);
      expect((await q.pass()).released).toHaveLength(1);
      await heartbeat.promoteDueScheduledRetries();
      await q.settle();
      await q.pass();
      expect(await replays(f.companyId)).toEqual([]);
      expect(started).toEqual([q.called]);
    }, async () => undefined), 120_000);
  });

  it("204.2 releases the work when the account that stopped is removed and another is the default", async () => {
    const f = await seed();
    const agentId = await f.role();
    const held = await f.hold(await f.stop(agentId, f.before));
    await f.choose(f.after);
    await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.before.grantId));
    expect((await recheckHeldAccounts(db)).released).toEqual([held.id]);
  }, 60_000);

  it("204.3 and 204.8 leave the retry as it is while no step can be used, and say which account comes back first", async () => {
    const f = await seed();
    const agentId = await f.role();
    const held = await f.hold(await f.stop(agentId, f.before));
    const first = await recheckHeldAccounts(db);
    expect(first.released).toEqual([]);
    expect(first.nextAt).toBeGreaterThan(Date.now());
    expect(first.nextAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
    // Another change that frees nothing: the same retry, at the same time.
    const other = await f.account("Another full account", "user");
    usage.set(other.connectionId, { used: 100, credits: false });
    await f.choose(other);
    expect((await recheckHeldAccounts(db)).released).toEqual([]);
    const now = await f.runOf(held.id);
    expect(now).toMatchObject({ status: "scheduled_retry", scheduledRetryAt: held.scheduledRetryAt });
    expect(now.contextSnapshot?.aiLimitBlock).toMatchObject({ engine: "codex", resetReported: true });
    // Everyone who can read the task sees it: a person's own account keeps its name to itself.
    expect(["Studio", "Own sign-in"]).toContain((now.contextSnapshot?.aiLimitBlock as any).accountName);
    expect(JSON.stringify(now.contextSnapshot)).not.toContain("Another full account");
    // Retry now is told the same, and does not move the retry.
    expect(await standingAiLimit(db, now)).toMatchObject({ engine: "codex", resetReported: true });
    expect(await f.runOf(held.id)).toMatchObject({ status: "scheduled_retry", scheduledRetryAt: held.scheduledRetryAt });
  }, 60_000);

  it("204.4 leaves a chain's waits to the recheck when an account changes, and still releases them on a reply", async () => {
    const f = await seed();
    const agentId = await f.role();
    const straight = await f.hold(await f.stop(agentId, f.before)), waited = await f.hold(await f.wait(agentId));
    expect(await releaseProviderLimitWaits(db, { companyId: f.companyId, reason: "ai_connection_changed", agentId })).toEqual([]);
    expect((await releaseProviderLimitWaits(db, { companyId: f.companyId, reason: "user_reply", agentId })).sort()).toEqual([straight.id, waited.id].sort());
    // Without a chain nothing else would release it: an account change does, as before.
    const single = await seed({ chain: false });
    const role = await single.role();
    const held = await single.hold(await single.wait(role, { grantId: single.before.grantId }));
    expect(await releaseProviderLimitWaits(db, { companyId: single.companyId, reason: "ai_connection_changed", grantIds: [single.before.grantId] })).toEqual([held.id]);
  }, 60_000);

  it("204.5 releases the work once a usable account is opened to the role or signed in again", async () => {
    const f = await seed();
    const agentId = await f.role();
    const closed = await f.account("Not open to the role", "user", false);
    usage.set(closed.connectionId, { used: 5 });
    await f.choose(closed);
    const held = await f.hold(await f.wait(agentId));
    expect((await recheckHeldAccounts(db)).released).toEqual([]);
    await db.insert(toolConnectionInstalls).values({ companyId: f.companyId, connectionId: closed.connectionId, targetType: "agent", targetId: agentId });
    expect((await recheckHeldAccounts(db)).released).toEqual([held.id]);

    // The shared account needed a new sign-in: unusable until then, whatever was read before.
    const g = await seed();
    const other = await g.role();
    await g.stop(other, g.before);
    await db.update(toolConnections).set({ healthStatus: "error" }).where(eq(toolConnections.id, g.shared.connectionId));
    const waiting = await g.hold(await g.wait(other));
    expect((await recheckHeldAccounts(db)).released).toEqual([]);
    expect(reads).not.toContain(g.shared.connectionId);
    await db.update(toolConnections).set({ healthStatus: "ok" }).where(eq(toolConnections.id, g.shared.connectionId));
    usage.set(g.shared.connectionId, { used: 0 });
    expect((await recheckHeldAccounts(db)).released).toEqual([waiting.id]);
  }, 60_000);

  it("204.6 and 204.7 release the work when usage is back early, or credits were added", async () => {
    const f = await seed();
    const agentId = await f.role();
    await f.stop(agentId, f.before);
    const held = await f.hold(await f.wait(agentId));
    expect((await recheckHeldAccounts(db)).released).toEqual([]);
    usage.set(f.shared.connectionId, { used: 3 });
    // Not due yet: nothing is read again.
    expect((await recheckHeldAccounts(db)).released).toEqual([]);
    forgetAccountUsage(f.companyId, f.shared.connectionId);
    expect((await recheckHeldAccounts(db)).released).toEqual([held.id]);

    const g = await seed();
    const other = await g.role();
    const stopped = await g.hold(await g.stop(other, g.before));
    usage.set(g.before.connectionId, { used: 100, credits: false });
    expect((await recheckHeldAccounts(db)).released).toEqual([]);
    usage.set(g.before.connectionId, { used: 100, credits: true });
    forgetAccountUsage(g.companyId, g.before.connectionId);
    expect((await recheckHeldAccounts(db)).released).toEqual([stopped.id]);
    expect(await g.starts(stopped.id)).toBe(true);
    // The use of paid credits is reported, once.
    const alerts = (await db.select().from(activityLog).where(and(eq(activityLog.companyId, g.companyId), eq(activityLog.entityId, other))))
      .filter(row => (row.details as any)?.aiFallback?.kind === "paid_credits");
    expect(alerts).toHaveLength(1);
  }, 60_000);

  it("204.11 releases the other work of a role after one of its runs succeeded on the account that had stopped", async () => {
    const f = await seed();
    const agentId = await f.role();
    // The account cannot be read: only the runs tell.
    usage.delete(f.before.connectionId);
    const held = await f.hold(await f.stop(agentId, f.before, new Date(Date.now() - 10 * 60_000)));
    expect((await recheckHeldAccounts(db)).released).toEqual([]);
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId, responsibleUserId: f.userId, invocationSource: "on_demand", triggerDetail: "manual",
      status: "succeeded", startedAt: new Date(Date.now() - 5 * 60_000), finishedAt: new Date(Date.now() - 60_000), contextSnapshot: { aiConnection: { ...OWN, ...f.before } } });
    expect((await recheckHeldAccounts(db)).released).toEqual([held.id]);
  }, 60_000);

  it("204.12 keeps one wait and does not loop when the default goes back to the full account", async () => {
    const f = await seed();
    const agentId = await f.role();
    const held = await f.hold(await f.stop(agentId, f.before));
    await f.choose(f.after);
    await f.choose(f.before);
    for (let pass = 0; pass < 3; pass += 1) expect((await recheckHeldAccounts(db)).released).toEqual([]);
    expect(await f.runOf(held.id)).toMatchObject({ status: "scheduled_retry", scheduledRetryAt: held.scheduledRetryAt });
    // A retry released a moment ago and held again is not released once more at once.
    const again = await f.hold(await f.wait(agentId), { providerLimitRecheck: { reason: "ai_account_available", requestedAt: new Date().toISOString() } });
    await f.choose(f.after);
    const pass = await recheckHeldAccounts(db);
    expect(pass.released).toEqual([held.id]);
    expect(pass.nextAt).toBeLessThanOrEqual(Date.now() + 2 * 60_000);
    expect(isDue(await f.runOf(again.id))).toBe(false);
  }, 60_000);

  // As the save of the role plays it: the switch of the chain only, on a server that may have read no account yet.
  async function turn(f: Awaited<ReturnType<typeof seed>>, agentId: string, enabled: boolean) {
    const existing = await f.agentOf(agentId);
    const next = settleAiChainOnSave(existing, existing.adapterType, existing.adapterConfig,
      { ...existing.runtimeConfig, aiFallback: { ...(existing.runtimeConfig.aiFallback as object), enabled } });
    await db.update(agents).set({ runtimeConfig: next! }).where(eq(agents.id, agentId));
    await applyAiFallbackOnSave(db, agentId, new Date());
    return (await f.agentOf(agentId)).runtimeConfig.aiConnection;
  }

  it.each([
    { name: "the default account was changed meanwhile", changed: true },
    { name: "the account that refused has usage again", changed: false },
  ])("starts the work of a role whose chain is turned on again while an old refusal still runs: $name", async ({ changed }) => {
    for (const read of [true, false]) {
      const f = await seed();
      const agentId = await f.role();
      const held = await f.hold(await f.stop(agentId, f.before, new Date(Date.now() - 10 * 60_000)));
      expect(await turn(f, agentId, false)).toEqual(OWN);
      if (changed) await f.choose(f.after);
      else usage.set(f.before.connectionId, { used: 10 });
      // The chain is off: it decides nothing.
      expect((await recheckHeldAccounts(db)).released).toEqual([]);
      if (read) for (const account of [f.shared, f.before, f.after]) await readAccountUsage(db, { companyId: f.companyId, ...account });
      // With no usage read yet, the save takes the first step for usable, although its account is full.
      expect(await turn(f, agentId, true)).toMatchObject(read ? OWN : { mode: "shared", ...f.shared });
      expect((await recheckHeldAccounts(db)).released).toEqual([held.id]);
      // The first start reads the accounts: it comes back to the own sign-in, then starts there.
      if (!read) expect(await f.starts(held.id)).toBe(false);
      expect(await f.starts(held.id)).toBe(true);
      expect((await f.agentOf(agentId)).runtimeConfig.aiConnection).toEqual(OWN);
      expect((await recheckHeldAccounts(db)).released).toEqual([]);
    }
  }, 60_000);

  it("keeps the work of a role waiting when its chain is turned on again and every account is still full", async () => {
    const f = await seed();
    const agentId = await f.role();
    const held = await f.hold(await f.stop(agentId, f.before));
    await turn(f, agentId, false);
    await turn(f, agentId, true);
    for (let pass = 0; pass < 2; pass += 1) expect((await recheckHeldAccounts(db)).released).toEqual([]);
    expect(await f.runOf(held.id)).toMatchObject({ status: "scheduled_retry", scheduledRetryAt: held.scheduledRetryAt });
    expect(await f.starts(held.id)).toBe(false);
    // Usable again: it starts, wherever the switch left the role.
    await db.update(heartbeatRuns).set({ status: "scheduled_retry" }).where(eq(heartbeatRuns.id, held.id));
    await f.choose(f.after);
    expect((await recheckHeldAccounts(db)).released).toEqual([held.id]);
  }, 60_000);

  it("starts every run released together when the role has to move, the ones that find it moved already too", async () => {
    const f = await seed();
    const agentId = await f.role();
    await f.stop(agentId, f.before);
    const held = [await f.hold(await f.wait(agentId)), await f.hold(await f.wait(agentId))];
    usage.set(f.shared.connectionId, { used: 5 });
    expect((await recheckHeldAccounts(db)).released.sort()).toEqual(held.map(run => run.id).sort());
    // Both runs were read with the role's settings of before the move.
    const before = await f.agentOf(agentId);
    const codes: string[] = [];
    for (const { id } of held) {
      const [run] = await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, id)).returning();
      expect(await createProviderLimitWait(db, {
        setRunStatusIfRunning: vi.fn(async (_id: string, _status: string, patch: { errorCode: string }) => { codes.push(patch.errorCode); return { updated: true, run }; }),
        setWakeupStatus: vi.fn(async () => undefined), appendRunEvent: vi.fn(async () => undefined), scheduleBoundedRetryForRun: vi.fn(async () => ({ outcome: "scheduled" })),
        releaseIssueExecutionAndPromote: vi.fn(async () => undefined), finalizeAgentStatus: vi.fn(async () => undefined),
      } as never).deferRunForProviderLimit(run!, before, { resumingAdmittedRun: false, conversation: false })).toBe(true);
    }
    // Neither waits for the account the role has left.
    expect(codes).toEqual(["ai_fallback_move", "ai_fallback_move"]);
    expect((await f.agentOf(agentId)).runtimeConfig.aiConnection).toMatchObject({ mode: "shared", connectionId: f.shared.connectionId });
  }, 60_000);

  it("judges a wait for one account again after a first release, and gives a role moved to a pool back its work at once", async () => {
    const f = await seed();
    const agentId = await f.role();
    await f.stop(agentId, f.before);
    const mark = { providerLimitRecheck: { reason: "ai_account_available", requestedAt: new Date(Date.now() - 16 * 60_000).toISOString() } };
    const single = await f.hold(await f.wait(agentId, { grantId: f.before.grantId }), mark);
    expect((await recheckHeldAccounts(db)).released).toEqual([]);
    await f.choose(f.after);
    expect((await recheckHeldAccounts(db)).released).toEqual([single.id]);

    const pooled = await f.role();
    const waiting = await f.hold(await f.wait(pooled), { aiLimitBlock: { step: 1 } });
    const agent = await f.agentOf(pooled);
    await db.update(agents).set({ runtimeConfig: { ...agent.runtimeConfig, aiConnection: { mode: "router", connectionId: randomUUID() } } }).where(eq(agents.id, pooled));
    expect(await releaseProviderLimitWaits(db, { companyId: f.companyId, reason: "ai_connection_changed", agentId: pooled })).toEqual([waiting.id]);
    expect((await f.runOf(waiting.id)).contextSnapshot).not.toHaveProperty("aiLimitBlock");
  }, 60_000);

  it("STUDIO-0203: moves a role onto a person's own account, for that person's runs only", async () => {
    const f = await seed();
    const agentId = await f.role();
    const steps = [{ engine: "codex", ...f.after, label: "Mine" }, { engine: "codex", ...f.shared }, { engine: "codex" }];
    await db.update(agents).set({ runtimeConfig: { aiConnection: OWN, aiFallback: { enabled: true, steps } } }).where(eq(agents.id, agentId));
    usage.set(f.shared.connectionId, { used: 10 });
    const planFor = async (responsibleUserId: string) => (await planAiFallback(db, await f.agentOf(agentId), new Date(), { responsibleUserId }))!;
    // 203.4: bound as that person's account, whatever the chain that was sent says.
    const plan = await planFor(f.userId);
    expect(plan).toMatchObject({ current: 2, target: 0 });
    expect(await applyAiFallbackStep(db, await f.agentOf(agentId), plan, { runId: null, now: new Date() })).toBe(true);
    expect((await f.agentOf(agentId)).runtimeConfig.aiConnection).toEqual({ provider: "openai", method: "subscription", mode: "delegated", ...f.after });
    expect(await planFor(f.userId)).toMatchObject({ current: 0, target: 0 });
    // 203.6: for another person the step is passed over; a run they start by hand moves the role instead of failing.
    const other = `other-${f.companyId}`;
    await db.insert(authUsers).values({ id: other, name: "Other", email: `${other}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalId: other, principalType: "user", status: "active", membershipRole: "member" });
    expect(await planFor(other)).toMatchObject({ current: 0, target: 1 });
    const [manual] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId, responsibleUserId: other, invocationSource: "on_demand", triggerDetail: "manual",
      status: "scheduled_retry", contextSnapshot: {} }).returning();
    expect(await f.starts(manual!.id)).toBe(false);
    expect((await f.agentOf(agentId)).runtimeConfig.aiConnection).toMatchObject({ mode: "shared", ...f.shared });
  }, 60_000);

  it("STUDIO-0203: moves the role before the work of a run that goes on for the author of a comment", () => withServer(async (heartbeat, started) => {
    const f = await seed();
    const agentId = await f.role(), other = `other-${f.companyId}`, issueId = randomUUID(), commentId = randomUUID();
    usage.set(f.shared.connectionId, { used: 10 });
    await db.update(agents).set({ runtimeConfig: { aiConnection: OWN, aiFallback: { enabled: true, steps: [{ engine: "codex", ...f.after }, { engine: "codex", ...f.shared }, { engine: "codex" }] } } }).where(eq(agents.id, agentId));
    const ontoOwnersAccount = async () => {
      const plan = await planAiFallback(db, await f.agentOf(agentId), new Date(), { responsibleUserId: f.userId });
      expect(await applyAiFallbackStep(db, await f.agentOf(agentId), plan!, { runId: null, now: new Date() })).toBe(true);
      expect((await f.agentOf(agentId)).runtimeConfig.aiConnection).toMatchObject({ mode: "delegated", ...f.after });
    };
    const settle = async (now?: Date) => {
      if (now) await heartbeat.promoteDueScheduledRetries(now);
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
    };
    await ontoOwnersAccount();
    await db.insert(authUsers).values({ id: other, name: "Other", email: `${other}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalId: other, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Work of the owner", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: f.userId, issueNumber: 1 });
    await db.insert(issueComments).values({ id: commentId, companyId: f.companyId, issueId, authorType: "user", authorUserId: other, body: "Please look at this too." });
    const wake = async (context: Record<string, unknown>) => {
      const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId, scopeKind: "issue", issueId, responsibleUserId: f.userId, invocationSource: "automation",
        triggerDetail: "system", status: "queued", contextSnapshot: { issueId, taskId: issueId, ...context } }).returning();
      await db.update(issues).set({ status: "in_progress", executionRunId: run!.id, executionLockedAt: new Date() }).where(eq(issues.id, issueId));
      return run!.id;
    };
    /** The start moves the role and does no work; the retry then works for the author, on the shared account. */
    const movesFirst = async (runId: string, context: Record<string, unknown> = {}) => {
      const before = started.length;
      await settle();
      expect(started).toHaveLength(before);
      expect(await f.runOf(runId)).toMatchObject({ status: "cancelled", errorCode: "ai_fallback_move" });
      expect((await f.agentOf(agentId)).runtimeConfig.aiConnection).toMatchObject({ mode: "shared", ...f.shared });
      await settle(new Date(Date.now() + 5_000));
      const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
      expect(retry).toMatchObject({ status: "succeeded", responsibleUserId: other, contextSnapshot: { ...context, aiConnection: f.shared } });
      expect(started).toHaveLength(before + 1);
    };
    const comment = { wakeCommentId: commentId };
    await movesFirst(await wake({ wakeReason: "issue_commented", ...comment }), comment);
    // Later the role is back on the owner's account and the task is woken on its own. It is claimed for its owner, and
    // goes on for the author of the comment: only the check made once that person is known can move the role.
    await ontoOwnersAccount();
    await movesFirst(await wake({ wakeReason: "issue_continuation_needed" }));
  }), 120_000);

  it("203.9 closes both steps when the default account is also a named step, with one read", async () => {
    const f = await seed();
    const agentId = await f.role();
    const steps = [{ engine: "codex", ...f.before }, { engine: "codex" }, { engine: "codex", ...f.shared }];
    await db.update(agents).set({ runtimeConfig: { aiConnection: OWN, aiFallback: { enabled: true, steps } } }).where(eq(agents.id, agentId));
    const plan = await planAiFallback(db, await f.agentOf(agentId), new Date(), { responsibleUserId: f.userId });
    expect(plan!.blockedUntil.slice(0, 2)).toEqual([expect.any(Date), expect.any(Date)]);
    expect(plan!.accounts.slice(0, 2)).toEqual([f.before, f.before]);
    expect(reads.filter(id => id === f.before.connectionId)).toHaveLength(1);
  }, 60_000);

  it("judges held work and its start alike when the newest read was refused", async () => {
    const f = await seed();
    const agentId = await f.role();
    await f.stop(agentId, f.before);
    const held = await f.hold(await f.wait(agentId));
    // After the stop one read showed the account free; the provider refuses the next one.
    usage.set(f.before.connectionId, { used: 10 });
    await readAccountUsage(db, { companyId: f.companyId, ...f.before });
    await readAccountUsage(db, { companyId: f.companyId, ...f.shared });
    usage.clear();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3 * 60_000 });
    try {
      for (const account of [f.before, f.shared]) expect((await readAccountUsage(db, { companyId: f.companyId, ...account })).status).toBe("unavailable");
      for (let pass = 0; pass < 2; pass += 1) expect((await recheckHeldAccounts(db)).released).toEqual([]);
      expect(await f.starts(held.id)).toBe(false);
      // The shared account is known to be full: a role with another usable step does not enter it.
      usage.set(f.after.connectionId, { used: 10 });
      await f.choose(f.after);
      expect(await planAiFallback(db, await f.agentOf(agentId), new Date(), { responsibleUserId: f.userId })).toMatchObject({ current: 1, target: 1 });
    } finally { vi.useRealTimers(); }
  }, 60_000);

  it("never names a person's own account, not even by the label of its step", async () => {
    const f = await seed();
    const agentId = await f.role();
    const steps = [{ engine: "codex", ...f.shared }, { engine: "codex", ...f.after, label: "A private name" }];
    // Just saved: the role is on neither step yet.
    await db.update(agents).set({ runtimeConfig: { aiConnection: OWN, aiFallback: { enabled: true, steps, pendingApply: "current" } } }).where(eq(agents.id, agentId));
    usage.set(f.after.connectionId, { used: 100, credits: false });
    await f.stop(agentId, f.after);
    const plan = await planAiFallback(db, await f.agentOf(agentId), new Date(), { responsibleUserId: f.userId });
    expect(plan!.target).toBeNull();
    // The stopped run announced its return before the shared account's.
    expect(await aiFallbackLimitBlock(db, await f.agentOf(agentId), plan!)).toMatchObject({ step: 2, engine: "codex", accountName: null });
  }, 60_000);

  it("STUDIO-0203: the activity everyone reads tells of a personal account without its name, its usage nor its return", async () => {
    const f = await seed();
    const agentId = await f.role(), now = new Date();
    const mine = { engine: "codex", ...f.after, label: "A private name" };
    const activity = async () => (await db.select({ details: activityLog.details }).from(activityLog).where(eq(activityLog.entityId, agentId)))
      .flatMap(row => (row.details as any)?.aiFallback?.kind ? [(row.details as any).aiFallback] : []);
    const plan = async () => (await planAiFallback(db, await f.agentOf(agentId), now, { responsibleUserId: f.userId }))!;
    // Onto the personal account on paid credits, then from it, full, onto the shared one.
    await db.update(agents).set({ runtimeConfig: { aiConnection: { ...OWN, mode: "shared", ...f.shared },
      aiFallback: { enabled: true, steps: [{ engine: "codex", ...f.shared, label: "Team" }, mine],
        saved: { codex: { adapterConfig: {}, aiConnection: OWN } } } } }).where(eq(agents.id, agentId));
    const base = await plan();
    const usageOf = { state: "paid_credits", until: now.toISOString(), checkedAt: now.toISOString(), errorCode: null, source: "read" } as never;
    const onto = { ...base, current: 0, target: 1, usageState: [null, usageOf] };
    expect(await applyAiFallbackStep(db, await f.agentOf(agentId), onto, { runId: null, now })).toBe(true);
    const agent = await f.agentOf(agentId), on = { ...onto, current: 1 };
    expect(await recordAiFallbackPaidCredits(db, agent, on, { runId: null as never, now })).toBe("paid_credits");
    // A run for another person: their plan holds no account for this step.
    await recordAiFallbackChainFull(db, agent, { ...on, target: null, accounts: [on.accounts[0]!, null] }, { runId: null as never, resetAt: now, now });
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId, status: "succeeded", finishedAt: now, invocationSource: "on_demand",
      contextSnapshot: { aiConnection: { provider: "anthropic", ...f.after } }, resultJson: { claudeRateLimit: { status: "allowed", isUsingOverage: true, overageSeen: true, rateLimitType: "five_hour", overageStatus: "allowed", resetsAt: now.toISOString() } } }).returning();
    expect(await recordPaidCreditsRun(db, agent, run!, now)).toBe(true);
    expect(await applyAiFallbackStep(db, agent, { ...on, target: 0, blockedUntil: [null, now] as never }, { runId: null, now })).toBe(true);

    const written = await activity();
    expect(JSON.stringify(written)).not.toContain("private name");
    expect(JSON.stringify(written)).not.toContain("My ");
    const one = (kind: string) => written.find(entry => entry.kind === kind);
    expect(one("switch")).toMatchObject({ from: "Team", to: "Personal account (step 2)", usageState: null });
    expect(one("return")).toMatchObject({ from: "Personal account (step 2)", to: "Team", fromResetAt: null });
    expect(one("chain_full")).toMatchObject({ from: "Personal account (step 2)" });
    expect(one("paid_credits")).toMatchObject({ stepLabel: "Personal account (step 2)", usageState: null, includedAgainAt: null, checkedAt: null });
    expect(one("paid_credits_run")).toMatchObject({ connectionName: "Personal account", usageState: null, includedAgainAt: null, rateLimitType: null, overageStatus: null });
  }, 60_000);

  it("STUDIO-0203: the agents list names a shared account, and never a person's own nor an address", async () => {
    const f = await seed();
    const agentId = await f.role(), address = await f.account("team@example.test", "organization");
    const shown = async (aiConnection: Record<string, unknown>) => {
      await db.update(agents).set({ runtimeConfig: { aiConnection } }).where(eq(agents.id, agentId));
      return (await describeAiChainNow(db, f.companyId, [await f.agentOf(agentId)], new Date())).get(agentId)!.accountName;
    };
    const on = (mode: string, account: Record<string, unknown>) => shown({ provider: "openai", method: "subscription", mode, ...account });
    expect(await on("shared", f.shared)).toBe("Studio");
    expect(await on("delegated", f.after)).toBe("Personal account");
    expect(await on("shared", address)).toBeNull();
    expect(await shown(OWN)).toBe("Own sign-in");
  }, 60_000);

  it("STUDIO-0203: spreads the runs of two people whose steps differ, from the second move on", () => {
    const now = new Date(), wait = (scheduledRetryAttempt: number) => moveRetryAt({ scheduledRetryAttempt }, now).getTime() - now.getTime();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      expect([0, 1, 3, 10, 50].map(wait)).toEqual([1_000, 2_000, 4_000, 11_000, 11_000]);
    } finally { random.mockRestore(); }
  });

  it("STUDIO-0203: keeps the role's own Codex sign-in found in an older revision, and shows its usage by the account a run would use", async () => {
    const f = await seed();
    const agentId = randomUUID();
    const claude = { provider: "anthropic", method: "subscription", mode: "shared", connectionId: randomUUID(), grantId: randomUUID() };
    const steps = [{ engine: "codex", ...f.after, model: "gpt-step" }, { engine: "codex" }];
    await db.insert(agents).values({ id: agentId, companyId: f.companyId, name: "Was on Codex", adapterType: "claude_local", status: "idle", adapterConfig: { model: "claude-test" },
      runtimeConfig: { aiConnection: claude, aiFallback: { enabled: true, steps, pendingApply: "current" } } });
    await db.insert(agentConfigRevisions).values({ companyId: f.companyId, agentId, source: "patch", changedKeys: ["adapterType"], beforeConfig: {},
      afterConfig: { adapterType: "codex_local", adapterConfig: { model: "gpt-own" }, runtimeConfig: { aiConnection: OWN } } });
    const plan = await planAiFallback(db, await f.agentOf(agentId), new Date(), { responsibleUserId: f.userId });
    expect(await applyAiFallbackStep(db, await f.agentOf(agentId), plan!, { runId: null, now: new Date() })).toBe(true);
    const moved = await f.agentOf(agentId);
    expect(moved.runtimeConfig.aiConnection).toMatchObject({ mode: "delegated", ...f.after });
    expect((moved.runtimeConfig.aiFallback as any).saved.codex).toEqual({ adapterConfig: { model: "gpt-own" }, aiConnection: OWN });

    // A role set on one account keeps it for that step: the viewer's own default is not shown in its place.
    await readAccountUsage(db, { companyId: f.companyId, ...f.before });
    expect((await describeAiFallbackUsageFor(db, moved, f.userId, new Date()))[1]).toMatchObject({ readable: true, ownNamed: false });
    const fixed = await f.account("Set on the role", "organization");
    const chain = moved.runtimeConfig.aiFallback as Record<string, any>;
    const set = { ...moved, runtimeConfig: { ...moved.runtimeConfig, aiFallback: { ...chain,
      saved: { codex: { adapterConfig: { model: "gpt-own" }, aiConnection: { ...OWN, mode: "shared", ...fixed } } } } } };
    expect((await describeAiFallbackUsageFor(db, set, f.userId, new Date()))[1]).toMatchObject({ readable: false, ownNamed: true, read: null });
  }, 60_000);

  it("204.13 finds the own sign-in unusable for a person with no default account", async () => {
    const f = await seed();
    const agentId = await f.role();
    await db.delete(aiProviderDefaults).where(eq(aiProviderDefaults.companyId, f.companyId));
    const plan = await planAiFallback(db, await f.agentOf(agentId), new Date(), { responsibleUserId: f.userId });
    expect(plan).toMatchObject({ target: null, accounts: [f.shared, null] });
    expect(plan!.blockedUntil[1]).toBe("unavailable");
    // With no person at hand the step is judged as before.
    expect((await planAiFallback(db, await f.agentOf(agentId), new Date()))!.blockedUntil[1]).toBeNull();
  }, 60_000);

  it("does not read or release anything for a paused role, nor touch the wait of a router's pool", async () => {
    const f = await seed();
    const paused = await f.role(), routed = await f.role();
    const waits = [await f.hold(await f.wait(paused)), await f.hold(await f.wait(routed, { quotaScope: "pool", grantId: null }))];
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, paused));
    await f.choose(f.after);
    expect((await recheckHeldAccounts(db)).released).toEqual([]);
    expect(reads).toEqual([]);
    for (const held of waits) expect(isDue(await f.runOf(held.id))).toBe(false);
  }, 60_000);
});
