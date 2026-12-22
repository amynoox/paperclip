import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, environmentLeases, environments, heartbeatRuns,
  issueComments, issueRecoveryActions, issues, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { runningProcesses, type AdapterExecutionContext, type AdapterExecutionResult } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { readProcessStartedAt } from "../services/hot-restart.js";
import { getConversationOwnershipBlocker, listConversationOwnershipBlockers, OWNER_REMOTE_PROGRAM_STOP_UNPROVEN_ACTION,
} from "../services/conversation-continuation.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import { observeAwaitedSshEngineStops, registerSshEngineStopWork, SSH_ENGINE_STOP_HOLD_MS,
  SSH_ENGINE_STOP_OBSERVE_INTERVAL_MS } from "../services/ssh-engine-stop.js";

// What the ssh machines of these tests answer when they are asked for the programs of cancelled runs.
const machines = vi.hoisted(() => ({ silent: new Set<string>(), alive: new Set<string>(), unrecorded: new Set<string>(), hung: new Map<string, Promise<void>>(),
  asked: [] as { host: string; runIds: string[] }[] }));
vi.mock("@paperclipai/adapter-utils/ssh", async importOriginal => ({
  ...await importOriginal<typeof import("@paperclipai/adapter-utils/ssh")>(),
  readSshEngines: async ({ host }: { host: string }, runIds: readonly string[]) => {
    machines.asked.push({ host, runIds: [...runIds] });
    await machines.hung.get(host);
    return machines.silent.has(host) ? null : {
      gone: new Set(runIds.filter(id => !machines.alive.has(id) && !machines.unrecorded.has(id))),
      unrecorded: new Set(runIds.filter(id => machines.unrecorded.has(id))),
    };
  },
}));

// The first run of an agent listed here is the handing-over run: it starts a real child process, reports it as the
// run's process, and returns when the run is stopped. The child itself is left alive, as a provider process that is
// still stopping.
const handingOver = vi.hoisted(() => ({ agents: new Set<string>(), children: new Map<string, unknown>(),
  stopped: new Map<string, () => boolean | Promise<boolean>>() }));
const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_context: AdapterExecutionContext): Promise<AdapterExecutionResult> => ({
    exitCode: 0, signal: null, timedOut: false, errorMessage: null,
    summary: "Assignee turn.", provider: "test", model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

// STUDIO-0066: production, 17 Nov 2026, TR-1526. At 16:01:15 the Unity developer handed the task to the CTO in review,
// by a change of assignee alone. Its run 84d24f1c was cancelled with `issue_reassigned`; its process was still
// stopping and its environment lease was released at 16:01:32 only. At 16:01:18 the CTO's `issue_assigned` wake met
// `execution_owner_active` (`recoveryActionId: null`). It carried no comment, so it was written as a skipped receipt,
// which nothing reads again: the CTO had no run until a comment 58 minutes later.
const NOTICE_MARKER = "<!-- execution-owner-stall-notice -->";
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("hand-over wake while the previous run's process stops (STUDIO-0066)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const children = new Set<ChildProcess>();
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("handover-wake-process-stops-");
    db = createDb(database.connectionString);
    heartbeat = heartbeatService(db, { runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" } });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    for (const child of children) child.kill("SIGKILL");
    children.clear();
    machines.silent.clear(); machines.alive.clear(); machines.unrecorded.clear(); machines.hung.clear(); machines.asked.length = 0;
    handingOver.agents.clear(); handingOver.children.clear(); handingOver.stopped.clear();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    mockAdapterExecute.mockReset();
    mockAdapterExecute.mockImplementation(async () => ({ exitCode: 0, signal: null, timedOut: false, errorMessage: null,
      summary: "Assignee turn.", provider: "test", model: "test-model" }));
    runningProcesses.clear();
  });
  afterAll(async () => { await database?.cleanup(); });

  const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  async function stopChild(child: ChildProcess) {
    child.kill("SIGKILL");
    await vi.waitFor(() => expect(pidAlive(child.pid!)).toBe(false), { timeout: 5_000, interval: 50 });
  }
  async function liveChild() {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.add(child);
    await vi.waitFor(() => expect(child.pid && pidAlive(child.pid)).toBeTruthy(), { timeout: 5_000, interval: 20 });
    return child;
  }

  async function company() {
    const companyId = randomUUID(), dev = randomUUID(), cto = randomUUID(), other = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Hand-over", defaultResponsibleUserId: "responsible-user",
      issuePrefix: `H${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values([[dev, "Dev Unity"], [cto, "CTO"], [other, "Game Tester"]].map(([id, name]) => ({ id, companyId,
      name, role: "engineer", status: "active" as const, adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} })));
    return { companyId, dev, cto, other, issueId };
  }
  type Ids = Awaited<ReturnType<typeof company>>;

  /** The developer's run is already cancelled by the reassignment; its process or its lease is still there. */
  async function seedStoppedOwner(owner: "process" | "lease" | "remote_workspace") {
    const ids = await company();
    const devRunId = randomUUID();
    await db.insert(issues).values({ id: ids.issueId, companyId: ids.companyId, title: "Handed to review", status: "in_review",
      priority: "medium", assigneeAgentId: ids.cto });
    const child = owner === "process" ? await liveChild() : null;
    await db.insert(heartbeatRuns).values({ id: devRunId, companyId: ids.companyId, agentId: ids.dev, runtimeMode: "legacy",
      invocationSource: "assignment", status: owner === "remote_workspace" ? "failed" : "cancelled",
      errorCode: owner === "remote_workspace" ? "workspace_restore_failed" : "issue_reassigned",
      startedAt: new Date(Date.now() - 6 * 60_000), finishedAt: new Date(Date.now() - 3_000),
      processPid: child?.pid ?? null, contextSnapshot: { issueId: ids.issueId, taskId: ids.issueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } },
      error: "Cancelled before issue reassignment",
      resultJson: owner === "remote_workspace"
        ? { workspaceRestoreFailure: "restore_unsafe_archive",
          workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [] } }
        : { reassignmentStopConfirmed: true } });
    const [lease] = owner === "lease"
      ? await db.insert(environmentLeases).values({ companyId: ids.companyId, issueId: ids.issueId, heartbeatRunId: devRunId,
        status: "active" }).returning()
      : [null];
    const release = async () => {
      if (child) await stopChild(child);
      if (lease) await db.update(environmentLeases).set({ releasedAt: new Date(), status: "released" })
        .where(eq(environmentLeases.id, lease.id));
    };
    return { ...ids, devRunId, child, release };
  }
  type Fixture = Ids & { devRunId: string; release: () => Promise<void> };

  // The wake the issue update route sends on a change of assignee WITHOUT a comment (routes/issues.ts, addWakeup).
  function assignmentWake(f: Fixture, agentId = f.cto) {
    return heartbeat.wakeup(agentId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId, mutation: "update", interruptedRunId: f.devRunId },
      requestedByActorType: "agent", requestedByActorId: f.dev,
      contextSnapshot: { issueId: f.issueId, source: "issue.update", interruptedRunId: f.devRunId },
    });
  }
  const assignmentRuns = (f: Ids, agentId: string) => db.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, agentId),
      eq(heartbeatRuns.invocationSource, "assignment")));
  const wakesOf = (f: Ids, agentId: string) => db.select().from(agentWakeupRequests)
    .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.agentId, agentId)));
  const keptWakes = async (f: Ids, agentId: string) =>
    (await wakesOf(f, agentId)).filter(wake => wake.status === "deferred_issue_execution");
  const notes = (f: Ids) => db.select().from(issueComments).where(and(eq(issueComments.companyId, f.companyId),
    eq(issueComments.issueId, f.issueId), eq(issueComments.authorType, "system"), like(issueComments.body, `%${NOTICE_MARKER}%`)));
  const wakeRow = async (id: string) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0];
  async function startsOnce(f: Ids, agentId: string) {
    await vi.waitFor(async () => {
      expect((await assignmentRuns(f, agentId)).map(run => run.status)).toEqual(["succeeded"]);
    }, { timeout: 15_000, interval: 100 });
    const [run] = await assignmentRuns(f, agentId);
    await heartbeat.waitForRunExecutionDrain(run.id);
    return run;
  }

  async function keptWake(f: Fixture) {
    expect(await assignmentWake(f)).toBeNull();
    const kept = await keptWakes(f, f.cto);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ reason: "issue_assigned", source: "assignment", runId: null, finishedAt: null,
      payload: expect.objectContaining({ issueId: f.issueId, ownershipHandoverWake: true,
        executionWait: expect.objectContaining({ reason: "execution_recovery", recoveryActionId: null }) }) });
    return kept[0];
  }

  it("keeps the new assignee's wake while the reassigned run's real process is alive, then starts it when the process stops", async () => {
    // The real path: a run started by the heartbeat, with a real child process, cut by the reassignment as the issue
    // update route cuts it, then the route's wake of the new assignee.
    const ids = await company();
    await db.insert(issues).values({ id: ids.issueId, companyId: ids.companyId, title: "Handed to review", status: "todo",
      priority: "medium", assigneeAgentId: ids.dev });
    let providerProcess: ChildProcess | null = null;
    mockAdapterExecute.mockImplementation(async (context) => {
      if (context.agent.id !== ids.dev || providerProcess) return { exitCode: 0, signal: null, timedOut: false,
        errorMessage: null, summary: "Assignee turn.", provider: "test", model: "test-model" };
      providerProcess = await liveChild();
      const startedAt = await readProcessStartedAt(providerProcess.pid!).catch(() => null);
      await context.onSpawn?.({ pid: providerProcess.pid!, processGroupId: null, startedAt: startedAt ?? new Date().toISOString() });
      // The turn lasts until the run is stopped. The provider process is left alive: it is still stopping.
      await vi.waitFor(async () => {
        const [row] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, context.runId));
        expect(row?.status).not.toBe("running");
      }, { timeout: 30_000, interval: 50 });
      return { exitCode: null, signal: "SIGTERM", timedOut: false, errorMessage: "stopped", provider: "test", model: "test-model" };
    });
    const devRun = await heartbeat.wakeup(ids.dev, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: ids.issueId, mutation: "create" }, requestedByActorType: "user", requestedByActorId: "responsible-user",
      contextSnapshot: { issueId: ids.issueId, source: "issue.create" } });
    expect(devRun).not.toBeNull();
    await vi.waitFor(async () => {
      const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, devRun!.id));
      expect(row).toMatchObject({ status: "running", processPid: providerProcess?.pid });
    }, { timeout: 15_000, interval: 50 });

    // The developer hands the task to the CTO in review, by a change of assignee alone (routes/issues.ts).
    const cancelled = await heartbeat.cancelRun(devRun!.id, "Cancelled before issue reassignment", {
      errorCode: "issue_reassigned", resultJson: { reassignmentStopConfirmed: true, issueMutationStopId: randomUUID() },
      eventMessage: "run cancelled before issue reassignment", eventPayload: { issueId: ids.issueId } });
    expect(cancelled).toMatchObject({ status: "cancelled", errorCode: "issue_reassigned" });
    await db.update(issues).set({ assigneeAgentId: ids.cto, status: "in_review", updatedAt: new Date() })
      .where(eq(issues.id, ids.issueId));
    expect(pidAlive(providerProcess!.pid!)).toBe(true);
    expect(await getExecutionBlocker(db, ids.companyId, ids.issueId)).toMatchObject({ runId: devRun!.id,
      cause: "execution_owner_active", recoveryActionId: null,
      nextAction: "The previous provider process is still running. Stop it before continuing this task." });

    const f = { ...ids, devRunId: devRun!.id, release: async () => stopChild(providerProcess!) };
    const kept = await keptWake(f);
    // While the process is alive, a sweep starts nothing and keeps the wake.
    await heartbeat.resumeQueuedRuns();
    expect(await assignmentRuns(f, f.cto)).toHaveLength(0);
    expect(await wakeRow(kept.id)).toMatchObject({ status: "deferred_issue_execution", runId: null });
    expect(mockAdapterExecute.mock.calls.filter(([context]) => context?.agent.id === f.cto)).toHaveLength(0);

    await f.release();
    // The stopped run's own execution settles in the background (lease release, reconciliation action); under a busy
    // machine it can still be settling here. Read the hold once it has.
    await heartbeat.waitForRunExecutionDrain(devRun!.id, { timeoutMs: 30_000 });
    // The stand-in adapter returns no stop receipt, so the stopped run leaves a reconciliation action that a real
    // provider's acknowledged stop does not leave. Production shows that action cancelled after a reassignment
    // (TR-702, the fixture of STUDIO-0041): put it in that state, by hand. The issue update route is not driven.
    const reconciliation = await getExecutionBlocker(db, ids.companyId, ids.issueId);
    expect(reconciliation).toMatchObject({ runId: devRun!.id, cause: "legacy_execution_requires_reconciliation" });
    // While that action is open the kept wake waits. It must not wait in silence: past the limit the thread is told,
    // once, what holds; the wake stays kept and nothing starts.
    await heartbeat.resumeQueuedRuns();
    expect(await notes(f)).toHaveLength(0);
    await db.update(agentWakeupRequests).set({ requestedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(agentWakeupRequests.id, kept.id));
    await heartbeat.resumeQueuedRuns();
    await heartbeat.resumeQueuedRuns();
    const held = await notes(f);
    expect(held).toHaveLength(1);
    expect(held[0].body).toContain("CTO has not started on this task: its wake has waited 11 minutes behind the previous run of Dev Unity");
    expect(held[0].body).toContain(reconciliation!.nextAction);
    expect(held[0].body).toContain(`<!-- execution-owner-stall-notice-for:${devRun!.id}:${reconciliation!.recoveryActionId} -->`);
    expect(await wakeRow(kept.id)).toMatchObject({ status: "deferred_issue_execution", runId: null });
    expect(await assignmentRuns(f, f.cto)).toHaveLength(0);
    await db.update(issueRecoveryActions).set({ status: "cancelled", outcome: "cancelled", resolvedAt: new Date() })
      .where(and(eq(issueRecoveryActions.companyId, ids.companyId), eq(issueRecoveryActions.sourceIssueId, ids.issueId)));
    expect(await getExecutionBlocker(db, ids.companyId, ids.issueId)).toBeNull();
    await heartbeat.resumeQueuedRuns();
    const run = await startsOnce(f, f.cto);
    expect(run).toMatchObject({ agentId: f.cto, contextSnapshot: expect.objectContaining({ issueId: f.issueId, source: "issue.update" }) });
    expect(run.contextSnapshot).not.toHaveProperty("executionWait");
    expect(run.contextSnapshot).not.toHaveProperty("ownershipHandoverWake");
    // The kept copy was retired; ordinary admission wrote the run's own receipt, without the mark.
    expect(await wakeRow(kept.id)).toMatchObject({ status: "skipped", runId: null });
    const started = (await wakesOf(f, f.cto)).find(wake => wake.runId === run.id);
    expect(started?.payload).not.toHaveProperty("ownershipHandoverWake");
    // Delivered once: another sweep starts nothing.
    await heartbeat.resumeQueuedRuns();
    expect(await assignmentRuns(f, f.cto)).toHaveLength(1);
    expect(await keptWakes(f, f.cto)).toHaveLength(0);
    expect(await notes(f)).toHaveLength(1);
  }, 90_000);

  // The run that hands the task over makes the request itself: its process waits for the answer, then says its last
  // words. Only a cancel asked by somebody else cuts it.
  it.each([true, false])("a run closed by its own hand-over ends its turn, any other cancel cuts it (own turn: %s)", async ownTurn => {
    const ids = await company();
    await db.insert(issues).values({ id: ids.issueId, companyId: ids.companyId, title: "Handed to review", status: "todo",
      priority: "medium", assigneeAgentId: ids.dev });
    let providerProcess: ChildProcess | null = null;
    let signal: AbortSignal | undefined;
    let ended: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let lastWords = "";
    mockAdapterExecute.mockImplementation(async (context) => {
      if (context.agent.id !== ids.dev || providerProcess) return { exitCode: 0, signal: null, timedOut: false,
        errorMessage: null, summary: "Assignee turn.", provider: "test", model: "test-model" };
      signal = context.signal;
      // The provider ends its turn once it has read the answer (a line on its input).
      const child = spawn(process.execPath, ["-e",
        "process.stdin.once('data', () => { process.stdout.write('handed over', () => process.exit(0)); })"],
        { stdio: ["pipe", "pipe", "ignore"] });
      children.add(child);
      child.stdout!.on("data", chunk => { lastWords += String(chunk); });
      const closed = new Promise<void>(resolve => child.once("close", (code, sig) => { ended = { code, signal: sig }; resolve(); }));
      await vi.waitFor(() => expect(child.pid && pidAlive(child.pid)).toBeTruthy(), { timeout: 5_000, interval: 20 });
      // As runChildProcess registers it.
      runningProcesses.set(context.runId, { child, graceSec: 1, processGroupId: null } as never);
      providerProcess = child;
      const startedAt = await readProcessStartedAt(child.pid!).catch(() => null);
      await context.onSpawn?.({ pid: child.pid!, processGroupId: null, startedAt: startedAt ?? new Date().toISOString() });
      await closed;
      runningProcesses.delete(context.runId);
      return { exitCode: ended!.code, signal: ended!.signal, timedOut: false,
        errorMessage: ended!.code === 0 ? null : "stopped", provider: "test", model: "test-model" };
    });
    const devRun = await heartbeat.wakeup(ids.dev, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: ids.issueId, mutation: "create" }, requestedByActorType: "user", requestedByActorId: "responsible-user",
      contextSnapshot: { issueId: ids.issueId, source: "issue.create" } });
    await vi.waitFor(async () => {
      const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, devRun!.id));
      expect(row).toMatchObject({ status: "running", processPid: providerProcess?.pid });
    }, { timeout: 15_000, interval: 50 });

    const cancelled = await heartbeat.cancelRun(devRun!.id, "Cancelled before issue reassignment", {
      errorCode: "issue_reassigned", suppressImmediateRecovery: true, ...(ownTurn ? { requestedByOwnTurn: true } : {}),
      resultJson: { reassignmentStopConfirmed: true, issueMutationStopId: randomUUID() },
      eventMessage: "run cancelled before issue reassignment", eventPayload: { issueId: ids.issueId } });
    // The run is closed at once in both cases.
    expect(cancelled).toMatchObject({ status: "cancelled", errorCode: "issue_reassigned" });
    await db.update(issues).set({ assigneeAgentId: ids.cto, status: "in_review", updatedAt: new Date() })
      .where(eq(issues.id, ids.issueId));
    // The issue update route is not driven: like it, after the reassignment, retire the reconciliation action the
    // cancel left while the task was still the outgoing agent's. The end of the process must not write another one.
    await db.update(issueRecoveryActions).set({ status: "cancelled", outcome: "cancelled", resolvedAt: new Date() })
      .where(and(eq(issueRecoveryActions.companyId, ids.companyId), eq(issueRecoveryActions.sourceIssueId, ids.issueId)));

    if (!ownTurn) {
      await vi.waitFor(() => expect(ended).toMatchObject({ code: null, signal: expect.stringMatching(/^SIG/) }), { timeout: 5_000, interval: 20 });
      expect(signal?.aborted).toBe(true);
      expect(lastWords).toBe("");
      await heartbeat.waitForRunExecutionDrain(devRun!.id, { timeoutMs: 30_000 });
      return;
    }
    expect(ended).toBeNull();
    expect(pidAlive(providerProcess!.pid!)).toBe(true);
    expect(signal?.aborted).toBe(false);
    expect(runningProcesses.has(devRun!.id)).toBe(true);
    const f = { ...ids, devRunId: devRun!.id, release: async () => {} };
    const kept = await keptWake(f);
    await heartbeat.resumeQueuedRuns();
    expect(await assignmentRuns(f, f.cto)).toHaveLength(0);

    // The answer arrives, the turn ends, and the new assignee starts by itself.
    providerProcess!.stdin!.write("200\n");
    await vi.waitFor(() => expect(ended).toEqual({ code: 0, signal: null }), { timeout: 5_000, interval: 20 });
    expect(lastWords).toBe("handed over");
    await heartbeat.waitForRunExecutionDrain(devRun!.id, { timeoutMs: 30_000 });
    expect(await getExecutionBlocker(db, ids.companyId, ids.issueId)).toBeNull();
    await heartbeat.resumeQueuedRuns();
    await startsOnce(f, f.cto);
    expect(await wakeRow(kept.id)).toMatchObject({ status: "skipped", runId: null });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, devRun!.id)))[0])
      .toMatchObject({ status: "cancelled", errorCode: "issue_reassigned" });
  }, 60_000);

  it.each(["process", "lease"] as const)("keeps and then starts the wake behind the stopped run's %s", async owner => {
    const f = await seedStoppedOwner(owner);
    const kept = await keptWake(f);
    await heartbeat.resumeQueuedRuns();
    expect(await assignmentRuns(f, f.cto)).toHaveLength(0);
    await f.release();
    await heartbeat.resumeQueuedRuns();
    await startsOnce(f, f.cto);
    expect(await wakeRow(kept.id)).toMatchObject({ status: "skipped", runId: null });
  });

  it("counts a second hand-over wake on the kept one, and starts one run", async () => {
    const f = await seedStoppedOwner("process");
    const kept = await keptWake(f);
    expect(await assignmentWake(f)).toBeNull();
    expect(await assignmentWake(f)).toBeNull();
    const rows = await keptWakes(f, f.cto);
    expect(rows.map(row => row.id)).toEqual([kept.id]);
    expect(rows[0].coalescedCount).toBe(2);
    // The worker's next check is counted from `updatedAt`: counting a wake must not push it back.
    expect(rows[0].updatedAt.getTime()).toBe(kept.updatedAt.getTime());
    expect((await wakesOf(f, f.cto)).filter(wake => wake.status === "skipped")).toHaveLength(0);
    await f.release();
    await heartbeat.resumeQueuedRuns();
    await startsOnce(f, f.cto);
    await heartbeat.resumeQueuedRuns();
    expect(await assignmentRuns(f, f.cto)).toHaveLength(1);
  });

  it("tells the thread once when the process does not stop, keeps the wake, and still starts it when it stops", async () => {
    const f = await seedStoppedOwner("process");
    const kept = await keptWake(f);
    // Nine minutes: under the limit, nothing is written.
    await db.update(agentWakeupRequests).set({ requestedAt: new Date(Date.now() - 9 * 60_000) }).where(eq(agentWakeupRequests.id, kept.id));
    await heartbeat.resumeQueuedRuns();
    expect(await notes(f)).toHaveLength(0);
    // Eleven minutes: one note, and the wake stays kept.
    await db.update(agentWakeupRequests).set({ requestedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(agentWakeupRequests.id, kept.id));
    await heartbeat.resumeQueuedRuns();
    const [note] = await notes(f);
    expect(note.body).toContain("CTO has not started on this task: its wake has waited 11 minutes behind the previous run of Dev Unity");
    expect(note.body).toContain(`(${f.devRunId.slice(0, 8)})`);
    expect(note.body).toContain("The previous provider process is still running. Stop it before continuing this task.");
    expect(note.body).toContain("CTO starts by itself as soon as this hold is gone.");
    expect(note.body).toContain(`<!-- execution-owner-stall-notice-for:${f.devRunId}:owner -->`);
    expect(note).toMatchObject({ authorType: "system", authorAgentId: null });
    expect(await wakeRow(kept.id)).toMatchObject({ status: "deferred_issue_execution", runId: null });
    // No loop: later sweeps write nothing more and start nothing; the note wakes nobody.
    await heartbeat.resumeQueuedRuns();
    await heartbeat.resumeQueuedRuns();
    expect(await notes(f)).toHaveLength(1);
    expect(await assignmentRuns(f, f.cto)).toHaveLength(0);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect((await wakesOf(f, f.cto)).filter(wake => wake.id !== kept.id)).toHaveLength(0);
    // The process finally stops: the kept wake starts the assignee.
    await f.release();
    await heartbeat.resumeQueuedRuns();
    await startsOnce(f, f.cto);
    expect(await notes(f)).toHaveLength(1);
  });

  it("retires the kept wake when the assignee already ran on the task after it was kept", async () => {
    const f = await seedStoppedOwner("lease");
    const kept = await keptWake(f);
    await f.release();
    // Another wake of the CTO gets through first (a comment, as on TR-1078): its run reads the task.
    const commentId = randomUUID();
    await db.insert(issueComments).values({ id: commentId, companyId: f.companyId, issueId: f.issueId, authorAgentId: f.dev,
      body: "Ready for review." });
    const direct = await heartbeat.wakeup(f.cto, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId, commentId, mutation: "update" }, requestedByActorType: "agent", requestedByActorId: f.dev,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, commentId, wakeCommentId: commentId, source: "issue.update" } });
    expect(direct).not.toBeNull();
    await startsOnce(f, f.cto);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.resumeQueuedRuns();
    expect(await assignmentRuns(f, f.cto)).toHaveLength(1);                       // no second run for the same hand-over
    expect(await wakeRow(kept.id)).toMatchObject({ status: "cancelled", runId: null,
      error: expect.stringContaining(`Served by run ${direct!.id}`) });
    expect(await keptWakes(f, f.cto)).toHaveLength(0);
  });

  it("retires the kept wake of a former assignee at once when the task is handed on while the owner still holds", async () => {
    // Handed to the CTO (wake kept), then to the Game Tester before the developer's process has stopped.
    const f = await seedStoppedOwner("process");
    const first = await keptWake(f);
    await db.update(issues).set({ assigneeAgentId: f.other, updatedAt: new Date() }).where(eq(issues.id, f.issueId));
    expect(await assignmentWake(f, f.other)).toBeNull();
    expect(await wakeRow(first.id)).toMatchObject({ status: "cancelled", runId: null,
      error: "The task was handed to another assignee after this hand-over wake was kept" });
    const second = await keptWakes(f, f.other);
    expect(second).toHaveLength(1);
    expect(await keptWakes(f, f.cto)).toHaveLength(0);
    await f.release();
    await heartbeat.resumeQueuedRuns();
    await startsOnce(f, f.other);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.resumeQueuedRuns();
    expect(await assignmentRuns(f, f.cto)).toHaveLength(0);                         // the former assignee never runs
    expect(mockAdapterExecute.mock.calls.filter(([context]) => context?.agent.id === f.cto)).toHaveLength(0);
    expect(await assignmentRuns(f, f.other)).toHaveLength(1);
  });

  it("never promotes the kept wake of a former assignee when a run releases the task", async () => {
    // Handed to the CTO (wake kept), then to the Game Tester once the developer's process has stopped: the Game
    // Tester's wake meets no hold and starts at once, so nothing retires the CTO's kept wake at admission. When the
    // Game Tester's run releases the task, the drain reads the oldest deferred wake of the task: the CTO's.
    const f = await seedStoppedOwner("process");
    const orphan = await keptWake(f);
    await f.release();
    await db.update(issues).set({ assigneeAgentId: f.other, updatedAt: new Date() }).where(eq(issues.id, f.issueId));
    expect(await assignmentWake(f, f.other)).not.toBeNull();
    await startsOnce(f, f.other);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.resumeQueuedRuns();
    expect(await wakeRow(orphan.id)).toMatchObject({ status: "cancelled", runId: null,
      error: "The task was handed to another assignee after this hand-over wake was kept" });
    expect(await assignmentRuns(f, f.cto)).toHaveLength(0);
    expect(mockAdapterExecute.mock.calls.filter(([context]) => context?.agent.id === f.cto)).toHaveLength(0);
    expect(await assignmentRuns(f, f.other)).toHaveLength(1);
  });

  // The previous run worked over ssh. Its local ssh client is gone (the cancel ends it at once) and its lease is
  // released; whether its program ended on the machine is what only the machine can say.
  describe("behind the program of a cancelled ssh run", () => {
    async function seedSshOwner(options: { on?: Ids & { environmentId: string; host: string }; run?: Partial<typeof heartbeatRuns.$inferInsert>;
      assignee?: "cto" | "dev" } = {}) {
      const ids = options.on ? { ...options.on, issueId: randomUUID() } : await company();
      const devRunId = randomUUID();
      const host = options.on?.host ?? `machine-${randomUUID().slice(0, 8)}.test`;
      const environmentId = options.on?.environmentId ?? randomUUID();
      if (!options.on) await db.insert(environments).values({ id: environmentId, name: `Worker ${host}`, driver: "ssh", status: "active",
        config: { host, port: 22, username: "worker", remoteWorkspacePath: "/work", privateKey: null, privateKeySecretRef: null,
          knownHosts: null, strictHostKeyChecking: false } });
      await db.insert(issues).values({ id: ids.issueId, companyId: ids.companyId, title: "Handed over", status: "in_review",
        priority: "medium", assigneeAgentId: options.assignee === "dev" ? ids.dev : ids.cto });
      const client = await liveChild();
      await stopChild(client);
      await db.insert(heartbeatRuns).values({ id: devRunId, companyId: ids.companyId, agentId: ids.dev, runtimeMode: "legacy",
        invocationSource: "assignment", status: "cancelled", errorCode: "issue_reassigned", startedAt: new Date(Date.now() - 6 * 60_000),
        finishedAt: new Date(Date.now() - 3_000), processPid: client.pid!, contextSnapshot: { issueId: ids.issueId, taskId: ids.issueId },
        runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } }, error: "Cancelled before issue reassignment",
        resultJson: { reassignmentStopConfirmed: true }, ...options.run });
      const [lease] = await db.insert(environmentLeases).values({ companyId: ids.companyId, issueId: ids.issueId, environmentId,
        heartbeatRunId: devRunId, status: "active", provider: "ssh", leasePolicy: "ephemeral", providerLeaseId: `ssh://worker@${host}:22/work`,
        metadata: { driver: "ssh", host, port: 22, username: "worker" } }).returning();
      const read = async () => (await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease.id)))[0]!;
      const release = async () => { await environmentRuntimeService(db).releaseRunLeases(devRunId, "expired"); };
      return { ...ids, devRunId, environmentId, host, read, release };
    }
    type SshFixture = Awaited<ReturnType<typeof seedSshOwner>>;
    const stopOf = async (f: SshFixture) => (await f.read()).metadata?.sshEngineStop as Record<string, unknown> | undefined;
    /** The single read and the list read say the same. */
    async function hold(f: SshFixture) {
      const single = await getConversationOwnershipBlocker(db, f.companyId, f.issueId);
      expect((await listConversationOwnershipBlockers(db, f.companyId, [f.issueId])).get(f.issueId) ?? null).toEqual(single);
      return single?.nextAction ?? null;
    }
    const asked = (f: SshFixture) => machines.asked.filter(({ host }) => host === f.host);

    it("waits while the machine is silent, says so once after ten minutes, and starts once when it answers", async () => {
      const f = await seedSshOwner();
      machines.silent.add(f.host); machines.alive.add(f.devRunId);
      await f.release();
      // The lease is released exactly as before; the task passes to the hold of the remote program.
      expect(await f.read()).toMatchObject({ status: "expired", cleanupStatus: null, releasedAt: expect.any(Date) });
      expect(await stopOf(f)).toMatchObject({ state: "awaited" });
      expect(await hold(f)).toBe(OWNER_REMOTE_PROGRAM_STOP_UNPROVEN_ACTION);
      // A silent machine is asked once by the release, not in a loop.
      await vi.waitFor(() => expect(asked(f)).toHaveLength(1), { timeout: 5_000, interval: 20 });
      const kept = await keptWake(f);
      await heartbeat.resumeQueuedRuns();
      expect(await notes(f)).toHaveLength(0);
      await db.update(agentWakeupRequests).set({ requestedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(agentWakeupRequests.id, kept.id));
      for (let look = 0; look < 3; look++) { await observeAwaitedSshEngineStops(db); await heartbeat.resumeQueuedRuns(); }
      const [note, ...others] = await notes(f);
      expect(others).toHaveLength(0);
      expect(note.body).toContain("CTO has not started on this task: its wake has waited 11 minutes behind the previous run of Dev Unity");
      expect(note.body).toContain(OWNER_REMOTE_PROGRAM_STOP_UNPROVEN_ACTION);
      expect(asked(f)).toHaveLength(4);
      // The machine is back; the program is still there, so the new assignee still waits.
      machines.silent.clear();
      await observeAwaitedSshEngineStops(db);
      await heartbeat.resumeQueuedRuns();
      expect(await assignmentRuns(f, f.cto)).toHaveLength(0);
      // The program ended.
      machines.alive.clear();
      await observeAwaitedSshEngineStops(db);
      expect(await stopOf(f)).toMatchObject({ state: "settled", outcome: "gone" });
      expect(await hold(f)).toBeNull();
      await heartbeat.resumeQueuedRuns();
      await startsOnce(f, f.cto);
      const looks = asked(f).length;
      await observeAwaitedSshEngineStops(db);
      await heartbeat.resumeQueuedRuns();
      expect(await assignmentRuns(f, f.cto)).toHaveLength(1);
      expect(asked(f)).toHaveLength(looks);
      expect(await notes(f)).toHaveLength(1);
    }, 60_000);

    it("is not delayed by a machine that answers at once", async () => {
      const f = await seedSshOwner();
      await f.release();
      await vi.waitFor(async () => expect(await stopOf(f)).toMatchObject({ state: "settled", outcome: "gone" }), { timeout: 5_000, interval: 20 });
      expect(await hold(f)).toBeNull();
      expect(await assignmentWake(f)).not.toBeNull();
      await startsOnce(f, f.cto);
    });

    it("waits for the answer of the machine for a run without a record there, then goes on without calling it a stop", async () => {
      const f = await seedSshOwner();
      machines.silent.add(f.host); machines.unrecorded.add(f.devRunId);
      await f.release();
      await vi.waitFor(() => expect(asked(f)).toHaveLength(1), { timeout: 5_000, interval: 20 });
      expect(await hold(f)).toBe(OWNER_REMOTE_PROGRAM_STOP_UNPROVEN_ACTION);
      await keptWake(f);
      await heartbeat.resumeQueuedRuns();
      expect(await assignmentRuns(f, f.cto)).toHaveLength(0);
      machines.silent.clear();
      await observeAwaitedSshEngineStops(db);
      expect(await stopOf(f)).toMatchObject({ state: "settled", outcome: "no_record" });
      expect(await hold(f)).toBeNull();
      await heartbeat.resumeQueuedRuns();
      await startsOnce(f, f.cto);
    });

    it("asks a machine that answers again until the program has left", async () => {
      const f = await seedSshOwner();
      machines.alive.add(f.devRunId);
      await f.release();
      await vi.waitFor(() => expect(asked(f)).toHaveLength(2), { timeout: 5_000, interval: 20 });
      expect(await hold(f)).toBe(OWNER_REMOTE_PROGRAM_STOP_UNPROVEN_ACTION);
      machines.alive.clear();
      await vi.waitFor(async () => expect(await stopOf(f)).toMatchObject({ outcome: "gone" }), { timeout: 5_000, interval: 50 });
    }, 15_000);

    it("does not hold the agent the run belonged to", async () => {
      const f = await seedSshOwner({ assignee: "dev" });
      machines.silent.add(f.host);
      await f.release();
      expect(await stopOf(f)).toMatchObject({ state: "awaited" });
      expect(await hold(f)).toBeNull();
      await db.update(issues).set({ assigneeAgentId: f.cto }).where(eq(issues.id, f.issueId));
      expect(await hold(f)).toBe(OWNER_REMOTE_PROGRAM_STOP_UNPROVEN_ACTION);
    });

    it.each([
      ["failed by itself", { status: "failed", errorCode: "adapter_failed" }],
      ["succeeded", { status: "succeeded", errorCode: null }],
      ["was cancelled before its program was launched", { processPid: null }],
    ] as const)("does not ask for a run that %s", async (_name, run) => {
      const f = await seedSshOwner({ run });
      machines.silent.add(f.host);
      await f.release();
      expect(await stopOf(f)).toBeUndefined();
      expect(await f.read()).toMatchObject({ status: "expired", releasedAt: expect.any(Date) });
      await observeAwaitedSshEngineStops(db);
      expect(asked(f)).toHaveLength(0);
    });

    it("stops waiting two hours after the end of the run", async () => {
      expect(SSH_ENGINE_STOP_HOLD_MS).toBe(2 * 60 * 60_000);
      const late = await seedSshOwner({ run: { finishedAt: new Date(Date.now() - SSH_ENGINE_STOP_HOLD_MS - 1_000) } });
      machines.silent.add(late.host);
      await late.release();
      expect(await stopOf(late)).toBeUndefined();

      const f = await seedSshOwner();
      machines.silent.add(f.host);
      await f.release();
      const kept = await keptWake(f);
      const stop = await stopOf(f);
      await db.update(environmentLeases).set({ metadata: { ...(await f.read()).metadata,
        sshEngineStop: { ...stop, holdUntilMs: Date.now() - 1 } } }).where(eq(environmentLeases.environmentId, f.environmentId));
      expect(await hold(f)).toBeNull();
      await observeAwaitedSshEngineStops(db);
      expect(await stopOf(f)).toMatchObject({ state: "settled", outcome: "bound_reached" });
      await heartbeat.resumeQueuedRuns();
      await startsOnce(f, f.cto);
      expect(await wakeRow(kept.id)).toMatchObject({ status: "skipped" });
    });

    it.each(["another machine", "no machine"] as const)("does not wait for a machine its environment no longer names: %s", async now => {
      const f = await seedSshOwner();
      machines.silent.add(f.host);
      await f.release();
      await vi.waitFor(() => expect(asked(f)).toHaveLength(1), { timeout: 5_000, interval: 20 });
      if (now === "no machine") await db.delete(environments).where(eq(environments.id, f.environmentId));
      else {
        const [{ config }] = await db.select().from(environments).where(eq(environments.id, f.environmentId));
        await db.update(environments).set({ config: { ...config, host: "replacement.test" } }).where(eq(environments.id, f.environmentId));
      }
      await observeAwaitedSshEngineStops(db);
      expect(await stopOf(f)).toMatchObject({ state: "settled", outcome: "cannot_ask" });
      expect(await hold(f)).toBeNull();
      expect(machines.asked.some(({ host }) => host === "replacement.test")).toBe(false);
    });

    it("looks once per interval while a stop is awaited, at once after a restart, and never otherwise", async () => {
      type Task = { run: (signal: AbortSignal) => Promise<unknown>; nextRunAt?: () => number | null };
      const start = () => {
        let task: Task | undefined;
        registerSshEngineStopWork(db, { register: (_queue: string, registered: Task) => {
          task = registered;
          return { ready: Promise.resolve(), wake() {}, async stop() {} };
        } } as never, () => true);
        return async () => { await task!.run(new AbortController().signal); return task!.nextRunAt?.() ?? null; };
      };
      const look = start();
      expect(await look()).toBeNull();
      const f = await seedSshOwner();
      machines.silent.add(f.host); machines.alive.add(f.devRunId);
      const woken = vi.fn();
      const unsubscribe = subscribeDeliveryWork(db, DELIVERY_QUEUES.sshEngineStops, woken);
      try { await f.release(); } finally { unsubscribe(); }
      expect(woken).toHaveBeenCalled();
      await vi.waitFor(() => expect(asked(f)).toHaveLength(1), { timeout: 5_000, interval: 20 });
      // The release has just asked: the first look comes one interval later.
      const first = await look();
      expect(first! - Date.now()).toBeGreaterThan(SSH_ENGINE_STOP_OBSERVE_INTERVAL_MS - 10_000);
      expect(first! - Date.now()).toBeLessThanOrEqual(SSH_ENGINE_STOP_OBSERVE_INTERVAL_MS + 1_000);
      expect(asked(f)).toHaveLength(1);
      await db.update(environmentLeases).set({ releasedAt: new Date(Date.now() - SSH_ENGINE_STOP_OBSERVE_INTERVAL_MS - 1_000) })
        .where(eq(environmentLeases.heartbeatRunId, f.devRunId));
      expect((await look())! - Date.now()).toBeGreaterThan(SSH_ENGINE_STOP_OBSERVE_INTERVAL_MS - 10_000);
      expect(asked(f)).toHaveLength(2);
      await look();
      expect(asked(f)).toHaveLength(2);
      machines.silent.clear(); machines.alive.clear();
      expect(await start()()).toBeNull();
      expect(await stopOf(f)).toMatchObject({ state: "settled", outcome: "gone" });
      expect(await look()).toBeNull();
      expect(asked(f)).toHaveLength(3);
    }, 60_000);

    it("opens one connection at a time to a machine, whatever the number of runs released on it", async () => {
      const first = await seedSshOwner();
      const others = [await seedSshOwner({ on: first }), await seedSshOwner({ on: first })];
      let answer!: () => void;
      machines.hung.set(first.host, new Promise(resolve => { answer = resolve; }));
      await first.release();
      await vi.waitFor(() => expect(asked(first)).toHaveLength(1), { timeout: 5_000, interval: 20 });
      for (const f of others) await f.release();
      const look = observeAwaitedSshEngineStops(db);
      // The two later releases and the observation wait for the connection that is open.
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(asked(first).map(({ runIds }) => runIds)).toEqual([[first.devRunId]]);
      machines.hung.clear();
      answer();
      await look;
      for (const f of [first, ...others]) expect(await stopOf(f)).toMatchObject({ state: "settled", outcome: "gone" });
      expect(asked(first).map(({ runIds }) => [...runIds].sort())).toEqual([[first.devRunId], others.map(f => f.devRunId).sort()]);
    }, 15_000);

    it("asks once per machine for all its runs, and no machine waits for another", async () => {
      const first = await seedSshOwner();
      const second = await seedSshOwner({ on: first });
      const elsewhere = await seedSshOwner();
      for (const f of [first, second, elsewhere]) machines.alive.add(f.devRunId);
      machines.silent.add(first.host); machines.silent.add(elsewhere.host);
      for (const f of [first, second, elsewhere]) await f.release();
      // Two runs of a machine may share a question.
      await vi.waitFor(() => expect(new Set(machines.asked.flatMap(({ runIds }) => runIds)).size).toBe(3), { timeout: 5_000, interval: 20 });
      await new Promise(resolve => setTimeout(resolve, 50));
      machines.asked.length = 0; machines.alive.clear(); machines.silent.delete(elsewhere.host);
      let answer!: () => void;
      machines.hung.set(first.host, new Promise(resolve => { answer = resolve; }));
      const look = observeAwaitedSshEngineStops(db);
      await vi.waitFor(async () => expect(await stopOf(elsewhere)).toMatchObject({ outcome: "gone" }), { timeout: 5_000, interval: 20 });
      // A second look while one is waiting for the silent machine opens nothing more.
      const joined = observeAwaitedSshEngineStops(db);
      expect(await stopOf(first)).toMatchObject({ state: "awaited" });
      answer();
      await Promise.all([look, joined]);
      expect(asked(first)).toHaveLength(1);
      expect(asked(first)[0]!.runIds.sort()).toEqual([first.devRunId, second.devRunId].sort());
      expect(asked(elsewhere)).toHaveLength(1);
    });
  });

  it("leaves a wake of an agent that is not the assignee as a skipped receipt", async () => {
    const f = await seedStoppedOwner("process");
    expect(await assignmentWake(f, f.other)).toBeNull();
    expect(await keptWakes(f, f.other)).toHaveLength(0);
    expect((await wakesOf(f, f.other)).map(wake => wake.status)).toEqual(["skipped"]);
  });

  it("does not change a hold by a remote workspace that has not confirmed its stop", async () => {
    const f = await seedStoppedOwner("remote_workspace");
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ cause: "execution_owner_active",
      recoveryActionId: null, nextAction: expect.stringContaining("retained workspace environment has not confirmed") });
    expect(await assignmentWake(f)).toBeNull();
    expect(await keptWakes(f, f.cto)).toHaveLength(0);
    expect((await wakesOf(f, f.cto)).map(wake => wake.status)).toEqual(["skipped"]);
  });

  it("does not change a hold that carries a recovery action", async () => {
    const f = await seedStoppedOwner("process");
    await f.release();
    const earlierRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: earlierRunId, companyId: f.companyId, agentId: f.cto, runtimeMode: "legacy",
      invocationSource: "on_demand", status: "cancelled", errorCode: "cancelled",
      startedAt: new Date(Date.now() - 20 * 60_000), finishedAt: new Date(Date.now() - 19 * 60_000),
      createdAt: new Date(Date.now() - 20 * 60_000), contextSnapshot: { issueId: f.issueId, taskId: f.issueId },
      resultJson: { cancellation: { source: "operator", expected: true, reason: "Cancelled by the board" } } });
    const [action] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${earlierRunId}`, status: "active", ownerType: "board",
      nextAction: "Inspect the stopped work.", evidence: { runId: earlierRunId, automaticRecovery: { replay: "blocked" } } }).returning();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: action.id });
    expect(await assignmentWake(f)).toBeNull();
    expect(await keptWakes(f, f.cto)).toHaveLength(0);
    expect((await wakesOf(f, f.cto)).map(wake => wake.status)).toEqual(["skipped"]);
  });
});
