import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentTaskSessions, agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, environmentLeases, environments,
  heartbeatRunEvents, heartbeatRuns, issueComments, issueRecoveryActions, issues, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { resolveAdapterExecutionTargetCommandForLogs } from "@paperclipai/adapter-utils/execution-target";
import { runningProcesses, type AdapterExecutionContext, type AdapterExecutionResult } from "../adapters/index.ts";
import { redactEventPayload } from "../redaction.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { environmentService } from "../services/environments.js";
import { boundHeartbeatRunEventPayloadForStorage } from "../services/heartbeat/run-log.js";
import { appendHeartbeatRunEvent } from "../services/heartbeat-run-events.js";
import { deliverReconciledExecutions } from "../services/execution-recovery-resolution.js";
import { continueHeldExecutions, ensureFreshContinuation, resetBacklogContinuationPacingForTests } from "../services/fresh-continuation-fallback.js";
import {
  PROVIDER_STOP_OBSERVATION_RECORDED, REMOTE_ENGINE_STOP_UNPROVEN, hasEngineStopProof, observeProviderStop,
  recordProviderIdentityAnnouncement, remoteEngineStopOf,
} from "../services/provider-stop-proof.js";
import { remoteTerminationReceipt } from "../services/remote-execution-termination.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_context: AdapterExecutionContext): Promise<AdapterExecutionResult> => ({
    exitCode: 0, signal: null, timedOut: false, errorMessage: null,
    summary: "Turn.", provider: "test", model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

// STUDIO-0097, OWNER DECISION K. The official fallback continues the task of an unfinished run without waiting for its
// executor to stop (fresh-continuation-fallback.ts): a run the worker router dispatched, cut by a server restart, got a
// fresh run at once, and its engine could still be working on the worker machine. Ours comes first: no continuation
// starts until that engine's stop is proven; once it is, one continuation goes on in the task's folder and in the
// session the cut run kept. A pause cut does not reach the fallback (agent_paused is left to a person).
// Nothing records that proof today for a run the worker router dispatched, steered or on the classic launch
// (remoteEngineStopOf): its task waits for a person.
const ENGINE_PID = 4321;
const STARTED = "2026-12-01T10:00:00Z";
const CUT_SESSION = "thread-cut";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("the official fallback and a legacy run whose engine ran on another machine", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("fallback-remote-engine-stop-");
    db = createDb(database.connectionString);
    heartbeat = heartbeatService(db, { runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" } });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    resetBacklogContinuationPacingForTests(db);
  });
  afterAll(async () => { await database?.cleanup(); });

  type Shape = "routed" | "routed_classic" | "ssh" | "local";
  /**
   * An earlier turn of the assignee whose engine opened a session, kept for the task as production keeps it; then the
   * run that resumed it, as a server restart leaves it: failed (`process_lost`), its lease, and the hold on its task.
   * - `routed`: steered, a `local` lease, and it announced its engine (a run the worker router dispatched);
   * - `routed_classic`: the same dispatch on the classic launch: a `local` lease, neither steered nor announced;
   * - `ssh`: neither steered nor announced, a lease of the role's own ssh environment, released without a receipt;
   * - `local`: neither, a `local` lease: a run that ran on the server's own host.
   * Each one recorded its invocation before its engine started, as the server keeps it: the command, and the machine it
   * ran on when it ran over ssh.
   */
  async function seed(shape: Shape) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), sourceRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Cut task", defaultResponsibleUserId: "responsible-user",
      issuePrefix: `K${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Dev Unity", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Routed task", status: "todo", priority: "medium",
      assigneeAgentId: agentId });
    mockAdapterExecute.mockImplementationOnce(async () => ({ exitCode: 0, signal: null, timedOut: false, errorMessage: null,
      summary: "Turn.", provider: "test", model: "test-model", sessionId: CUT_SESSION, sessionDisplayId: CUT_SESSION,
      sessionParams: { sessionId: CUT_SESSION } }));
    await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId, mutation: "update" }, requestedByActorType: "user", requestedByActorId: "responsible-user",
      contextSnapshot: { issueId, taskId: issueId, source: "issue.update" } });
    let openerId = "";
    await vi.waitFor(async () => {
      const [run] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
      expect(run?.status).toBe("succeeded");
      openerId = run!.id;
    }, { timeout: 20_000, interval: 100 });
    await heartbeat.waitForRunExecutionDrain(openerId);
    // Whatever that turn's end asked of the role (its disposition repair) is set aside once quiet: the cut run below is
    // the task's latest.
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(and(eq(heartbeatRuns.agentId, agentId),
      inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"])));
    await db.update(agentWakeupRequests).set({ status: "cancelled", finishedAt: new Date() }).where(and(
      eq(agentWakeupRequests.agentId, agentId), inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution", "claimed"])));
    await db.update(issueRecoveryActions).set({ status: "cancelled", outcome: "cancelled", resolvedAt: new Date() })
      .where(and(eq(issueRecoveryActions.sourceIssueId, issueId), inArray(issueRecoveryActions.status, ["active", "escalated"])));
    const [opener] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, openerId));
    await new Promise(resolve => setTimeout(resolve, 20));
    // The run that resumed that session, cut by a server restart.
    const cutAt = new Date();
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, runtimeMode: "legacy",
      invocationSource: "assignment", issueId, status: "failed", errorCode: "process_lost",
      error: "Process lost -- server may have restarted; retrying once", startedAt: cutAt, finishedAt: cutAt, createdAt: cutAt,
      responsibleUserId: opener!.responsibleUserId, contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
      runnerProfileJson: { ...(opener!.runnerProfileJson ?? {}),
        ...(shape === "routed" ? { adapterInteractiveProtocol: "adapter_interactive_v1" } : {}) } });
    await db.update(agentTaskSessions).set({ lastRunId: sourceRunId }).where(and(eq(agentTaskSessions.companyId, companyId),
      eq(agentTaskSessions.agentId, agentId), eq(agentTaskSessions.taskKey, issueId)));
    const [session] = await db.select().from(agentTaskSessions).where(and(eq(agentTaskSessions.companyId, companyId),
      eq(agentTaskSessions.agentId, agentId), eq(agentTaskSessions.taskKey, issueId)));
    expect(session).toMatchObject({ sessionDisplayId: CUT_SESSION, lastRunId: sourceRunId });
    const finishedAt = cutAt;
    await db.update(issues).set({ status: "blocked", blockedTransitionAt: finishedAt, executionRunId: null, checkoutRunId: null })
      .where(eq(issues.id, issueId));
    const environmentId = shape === "ssh"
      ? (await db.insert(environments).values({ name: `Role machine ${companyId.slice(0, 8)}`, driver: "ssh",
        config: { host: "role-host-7", port: 22, username: "worker", remoteWorkspacePath: "/srv/work" } }).returning())[0]!.id
      : (await environmentService(db).ensureLocalEnvironment(companyId)).id;
    await db.insert(environmentLeases).values({ companyId, environmentId, heartbeatRunId: sourceRunId, issueId,
      provider: shape === "ssh" ? "ssh" : "local", status: "expired", leasePolicy: "ephemeral", releasedAt: finishedAt,
      ...(shape === "ssh" ? { providerLeaseId: `ssh://worker@role-host-7:22/srv/work/${sourceRunId}`, cleanupStatus: "success" } : {}),
      metadata: { agentId, driver: shape === "ssh" ? "ssh" : "local" } });
    const command = shape === "local" ? "/usr/local/bin/codex" : await resolveAdapterExecutionTargetCommandForLogs("codex", {
      kind: "remote", transport: "ssh", remoteCwd: "/srv/work", spec: { host: "role-host-7", port: 22, username: "worker",
        remoteWorkspacePath: "/srv/work", remoteCwd: "/srv/work", privateKey: null, knownHosts: null, strictHostKeyChecking: true } }, "/srv/work", {});
    await appendHeartbeatRunEvent(db, { companyId, runId: sourceRunId, agentId, eventType: "adapter.invoke", stream: "system",
      level: "info", message: "adapter invocation", payload: redactEventPayload(boundHeartbeatRunEventPayloadForStorage({
        adapterType: "codex_local", command, cwd: "/srv/work", commandArgs: ["exec", "--json", "-"], prompt: "Go on." })) });
    if (shape === "routed") await announceEngine({ companyId, agentId, sourceRunId });
    await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      status: "active", ownerType: "board", returnOwnerAgentId: agentId, cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${sourceRunId}`, nextAction: "Inspect the original failure.", maxAttempts: 3,
      createdAt: finishedAt, evidence: { runId: sourceRunId, originalFailureCode: "process_lost" } });
    mockAdapterExecute.mockClear();
    return { companyId, agentId, issueId, sourceRunId, since: cutAt };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;
  /** The adapter that drives the engine says which one it is, on its machine. */
  async function announceEngine(f: Pick<Fixture, "companyId" | "agentId" | "sourceRunId">) {
    expect(await recordProviderIdentityAnnouncement(db, { companyId: f.companyId, runId: f.sourceRunId, agentId: f.agentId }, {
      schema: "paperclip.provider-identity.v1", runId: f.sourceRunId, protocol: "codex_owned_v1", route: "router",
      machine: "role-host-7", providerPid: ENGINE_PID, providerStartedAt: STARTED, providerName: "codex" })).toEqual({ recorded: true });
  }

  /** The runs of the role created since the cut. */
  const runsAfter = (f: Fixture) => db.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, f.companyId), gt(heartbeatRuns.createdAt, f.since), ne(heartbeatRuns.id, f.sourceRunId)));
  const continuationRecords = (f: Fixture) => db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.sourceIssueId, f.issueId), sql`${issueRecoveryActions.evidence}->'freshContinuation' is not null`));
  const executions = (f: Fixture) => mockAdapterExecute.mock.calls.filter(([context]) => context?.agent.id === f.agentId);
  const trace = async (f: Fixture) => JSON.stringify({
    holds: (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId)))
      .map(hold => [hold.status, hold.outcome, hold.evidence.freshContinuation, hold.evidence.continuationDelivery]),
    wakes: (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))
      .map(wake => [wake.status, wake.reason, wake.error]),
    runs: (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
      .map(run => [run.id === f.sourceRunId ? "cut" : run.createdAt.getTime() - f.since.getTime(), run.status, run.errorCode,
        run.issueId === f.issueId, run.contextSnapshot?.wakeReason, run.contextSnapshot?.forceFreshSession]),
  });

  /** Every way the fallback is asked to continue the task: the disposition, the held sweep, the delivery. */
  async function askTheFallbackEveryWay(f: Fixture) {
    const asked = await ensureFreshContinuation(db, { companyId: f.companyId, runId: f.sourceRunId, trigger: "recovery_refused" });
    await continueHeldExecutions(db, new Date(Date.now() + 2 * 60 * 60_000));
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    return asked;
  }

  /** The server, asked to look at the machine of a run the worker router dispatched, does not: no proof can come from it. */
  async function expectNoObservation(f: Fixture) {
    expect(await observeProviderStop(db, { companyId: f.companyId, runId: f.sourceRunId }, { force: true })).toBe(false);
    expect(await db.select().from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, f.sourceRunId),
      eq(heartbeatRunEvents.eventType, PROVIDER_STOP_OBSERVATION_RECORDED)))).toHaveLength(0);
    expect(await hasEngineStopProof(db, f.companyId, f.sourceRunId)).toBe(false);
  }

  /** The server's own observation of the machine: the announced engine is absent and nothing was born since it started. */
  const recordEngineStopProof = (f: Fixture) => appendHeartbeatRunEvent(db, { companyId: f.companyId, runId: f.sourceRunId,
    agentId: f.agentId, eventType: PROVIDER_STOP_OBSERVATION_RECORDED, stream: "system", level: "info", message: "observed",
    payload: { schema: "paperclip.provider-stop-observation.v1", runId: f.sourceRunId, observedAt: new Date().toISOString(),
      outcome: "absent", reason: null, engine: null, since: [], sinceCount: 0, stopped: [],
      announced: { providerPid: ENGINE_PID, providerStartedAt: STARTED }, channel: "observation", recordedAt: new Date().toISOString() } });

  it("a routed run cut without the proof of its engine's stop: the fallback launches no second engine, by any of its paths", async () => {
    const f = await seed("routed");
    const before = await trace(f);
    expect(await askTheFallbackEveryWay(f), before).toEqual({ kind: "person_owned", reason: REMOTE_ENGINE_STOP_UNPROVEN });
    expect(await runsAfter(f), await trace(f)).toHaveLength(0);
    expect(executions(f)).toHaveLength(0);
    expect(await continuationRecords(f)).toHaveLength(0);
    await expectNoObservation(f);
  });

  it("a routed run on the classic launch, neither steered nor announced: no continuation, the task waits for a person", async () => {
    const f = await seed("routed_classic");
    const before = await trace(f);
    expect(await askTheFallbackEveryWay(f), before).toEqual({ kind: "person_owned", reason: REMOTE_ENGINE_STOP_UNPROVEN });
    expect(await runsAfter(f), await trace(f)).toHaveLength(0);
    expect(executions(f)).toHaveLength(0);
    expect(await continuationRecords(f)).toHaveLength(0);
    // Asked again after the server was asked to look at the machine: the same answer.
    await expectNoObservation(f);
    expect(await askTheFallbackEveryWay(f)).toEqual({ kind: "person_owned", reason: REMOTE_ENGINE_STOP_UNPROVEN });
    expect(await runsAfter(f), await trace(f)).toHaveLength(0);
    expect(await continuationRecords(f)).toHaveLength(0);
  });

  it("a run on the role's own ssh environment, released without a termination receipt: nothing starts either", async () => {
    const f = await seed("ssh");
    expect(await askTheFallbackEveryWay(f)).toEqual({ kind: "person_owned", reason: REMOTE_ENGINE_STOP_UNPROVEN });
    expect(await runsAfter(f), await trace(f)).toHaveLength(0);
    expect(executions(f)).toHaveLength(0);
    // Its invocation names a machine too, but that machine is its own lease's: the receipt of that lease is its proof.
    const [lease] = await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, f.sourceRunId));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.sourceRunId));
    expect(await remoteEngineStopOf(db, run!)).toEqual({ proven: false });
    await db.update(environmentLeases).set({ metadata: { ...lease!.metadata, remoteExecutionTermination:
      remoteTerminationReceipt(lease!, { providerLeaseId: lease!.providerLeaseId, state: "destroyed" }) } }).where(eq(environmentLeases.id, lease!.id));
    expect(await remoteEngineStopOf(db, run!)).toEqual({ proven: true });
  });

  // The other side of the gate. The proof is written by hand: the server records none for a routed run today.
  it("were the proof recorded: one continuation, in the task's folder and in the session the cut run kept", async () => {
    const f = await seed("routed");
    expect(await ensureFreshContinuation(db, { companyId: f.companyId, runId: f.sourceRunId, trigger: "recovery_refused" }))
      .toEqual({ kind: "person_owned", reason: REMOTE_ENGINE_STOP_UNPROVEN });
    await recordEngineStopProof(f);
    expect(await hasEngineStopProof(db, f.companyId, f.sourceRunId)).toBe(true);
    expect(await ensureFreshContinuation(db, { companyId: f.companyId, runId: f.sourceRunId, trigger: "recovery_refused" }))
      .toMatchObject({ kind: "continued", delivery: "recorded", isolation: "writer_ended" });
    const [record] = await continuationRecords(f);
    expect(record!.evidence.freshContinuation).toMatchObject({ isolation: "writer_ended", engineStopProvenSessionKept: true });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const continued = (await runsAfter(f)).filter(run => run.contextSnapshot?.recoveryActionId === record!.id);
    expect(continued, await trace(f)).toHaveLength(1);
    expect(continued[0]!.contextSnapshot).toMatchObject({ previousRunId: f.sourceRunId, engineStopProvenSessionKept: true });
    expect(continued[0]!.contextSnapshot?.forceFreshSession).not.toBe(true);
    expect(continued[0]!.contextSnapshot).not.toHaveProperty("freshContinuationIsolation");
    const [execution] = executions(f).filter(([context]) => context.runId === continued[0]!.id);
    expect(execution![0].runtime.sessionId ?? execution![0].runtime.sessionParams?.sessionId).toBe(CUT_SESSION);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    expect((await runsAfter(f)).filter(run => run.contextSnapshot?.recoveryActionId === record!.id)).toHaveLength(1);
  });

  it.each(["person", "role"] as const)("after the proof, a message of a %s comes before the delivery: its run is the continuation, in the cut run's session", async author => {
    const f = await seed("routed");
    await recordEngineStopProof(f);
    expect(await ensureFreshContinuation(db, { companyId: f.companyId, runId: f.sourceRunId, trigger: "recovery_refused" }))
      .toMatchObject({ kind: "continued", delivery: "recorded", isolation: "writer_ended" });
    const [record] = await continuationRecords(f);
    expect(record!.evidence).toMatchObject({ continuationDelivery: "pending" });
    const otherRoleId = randomUUID();
    if (author === "role") await db.insert(agents).values({ id: otherRoleId, companyId: f.companyId, name: "Reviewer", role: "engineer",
      status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, body: "One more point.",
      ...(author === "person" ? { authorUserId: "responsible-user" } : { authorAgentId: otherRoleId }) }).returning();
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: f.issueId, commentId: comment!.id }, requestedByActorType: author === "person" ? "user" : "agent",
      requestedByActorId: author === "person" ? "responsible-user" : otherRoleId,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, commentId: comment!.id, wakeCommentId: comment!.id,
        source: "issue.comment", wakeReason: "issue_commented" } });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const continued = (await runsAfter(f)).filter(run => run.contextSnapshot?.recoveryActionId === record!.id);
    expect(continued, await trace(f)).toHaveLength(1);
    expect(continued[0]).toMatchObject({ retryOfRunId: f.sourceRunId });
    expect(continued[0]!.contextSnapshot).toMatchObject({ wakeReason: "issue_commented", wakeCommentId: comment!.id,
      previousRunId: f.sourceRunId, engineStopProvenSessionKept: true });
    expect(continued[0]!.contextSnapshot?.forceFreshSession).not.toBe(true);
    const [execution] = executions(f).filter(([context]) => context.runId === continued[0]!.id);
    expect(execution![0].runtime.sessionId ?? execution![0].runtime.sessionParams?.sessionId).toBe(CUT_SESSION);
    expect((await continuationRecords(f))[0]!.evidence).toMatchObject({ continuationDelivery: "delivered", continuationRunId: continued[0]!.id });
  });

  it("a run that ran on the server's own host: the official fallback as it is, a fresh session", async () => {
    const f = await seed("local");
    expect(await ensureFreshContinuation(db, { companyId: f.companyId, runId: f.sourceRunId, trigger: "recovery_refused" }))
      .toMatchObject({ kind: "continued" });
    const [record] = await continuationRecords(f);
    expect(record!.evidence.freshContinuation).not.toHaveProperty("engineStopProvenSessionKept");
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const continued = (await runsAfter(f)).filter(run => run.contextSnapshot?.recoveryActionId === record!.id);
    expect(continued, await trace(f)).toHaveLength(1);
    expect(continued[0]!.contextSnapshot).toMatchObject({ forceFreshSession: true });
  });
});
