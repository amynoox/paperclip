import { randomUUID } from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments,
  issueRecoveryActions, issueThreadInteractions, issues, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { runningProcesses, type AdapterExecutionContext, type AdapterExecutionResult } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { buildHostServices } from "../services/plugin-host-services.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { deliverReconciledExecutions } from "../services/execution-recovery-resolution.js";
import { ensureFreshContinuation } from "../services/fresh-continuation-fallback.js";
import { replayWakesMissedDuringPause } from "../services/pause-missed-wakes.js";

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

// STUDIO-0075 (for STUDIO-0040): the official fallback turns the hold of a cut run into a recorded fresh continuation
// of the task, and a system wake that comes while that continuation has no run yet is skipped as
// `issue_continuation_pending`. The question wake of a role named by a card on the task, which is not the task's
// assignee, came from an agent, a plugin or the replay after a pause, so it counted as such a wake and was dropped for
// good. That role only answers its card: it still wakes once, and the task's continuation still runs once, after the
// card is answered (F26: a held run with an open card waits for the card).
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("question wake of a non-assignee responder on a task whose continuation is pending", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("addressee-wake-pending-continuation-");
    db = createDb(database.connectionString);
    heartbeat = heartbeatService(db, { runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" } });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
  });
  afterAll(async () => { await database?.cleanup(); });

  /** The assignee's run cut by a server restart, its hold, and the continuation the fallback recorded for it. */
  async function seed() {
    const companyId = randomUUID(), assignee = randomUUID(), responder = randomUUID(), issueId = randomUUID();
    const sourceRunId = randomUUID();
    const finishedAt = new Date(Date.now() - 60_000);
    await db.insert(companies).values({ id: companyId, name: "Continued task", defaultResponsibleUserId: "responsible-user",
      issuePrefix: `C${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values([assignee, responder].map((id, index) => ({ id, companyId,
      name: index ? "CTO" : "Dev Unity", role: "engineer", status: "idle" as const, adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} })));
    await db.insert(issues).values({ id: issueId, companyId, title: "Routed task", status: "blocked", priority: "medium",
      assigneeAgentId: assignee, blockedTransitionAt: finishedAt });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId: assignee, runtimeMode: "legacy",
      invocationSource: "assignment", issueId, status: "failed", errorCode: "process_lost",
      error: "Process lost -- server may have restarted; retrying once",
      startedAt: new Date(finishedAt.getTime() - 10 * 60_000), finishedAt, createdAt: new Date(finishedAt.getTime() - 11 * 60_000),
      responsibleUserId: "responsible-user", contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } } });
    await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      status: "active", ownerType: "board", returnOwnerAgentId: assignee, cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${sourceRunId}`, nextAction: "Inspect the original failure.", maxAttempts: 3,
      createdAt: finishedAt, evidence: { runId: sourceRunId, originalFailureCode: "process_lost" } });
    expect(await ensureFreshContinuation(db, { companyId, runId: sourceRunId, trigger: "recovery_refused" }))
      .toMatchObject({ kind: "continued", delivery: "recorded" });
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
    const f = { companyId, assignee, responder, issueId, sourceRunId };
    expect((await continuationRecord(f))!.evidence).toMatchObject({ continuationDelivery: "pending" });
    return f;
  }
  type Fixture = { companyId: string; assignee: string; responder: string; issueId: string; sourceRunId: string };

  const continuationRecord = async (f: Fixture) => (await db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.sourceIssueId, f.issueId), sql`${issueRecoveryActions.evidence}->'freshContinuation' is not null`)))[0];
  const runsOf = (f: Fixture, agentId: string) => db.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, agentId), ne(heartbeatRuns.id, f.sourceRunId)));
  const wakesOf = (f: Fixture, agentId: string) => db.select().from(agentWakeupRequests)
    .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.agentId, agentId)));
  const executionsOf = (agentId: string) => mockAdapterExecute.mock.calls.filter(([context]) => context?.agent.id === agentId);

  /** What the task, its continuation and the wakes of both roles hold, for a failed expectation. */
  const trace = async (f: Fixture) => JSON.stringify({
    continuation: (await continuationRecord(f))?.evidence,
    task: (await db.select().from(issues).where(eq(issues.id, f.issueId))).map(issue =>
      [issue.status, issue.executionRunId, issue.checkoutRunId, issue.assigneeAgentId === f.assignee]),
    cards: (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.issueId))).map(card => card.status),
    wakes: (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))
      .map(wake => [wake.agentId === f.assignee ? "assignee" : "responder", wake.status, wake.reason, wake.error, wake.payload?.executionWait]),
    runs: (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
      .map(run => [run.agentId === f.assignee ? "assignee" : "responder", run.status, run.contextSnapshot?.wakeReason]),
  });

  async function settledResponderRun(f: Fixture) {
    await vi.waitFor(async () => {
      expect((await runsOf(f, f.responder)).map(run => run.status)).toEqual(["succeeded"]);
    }, { timeout: 15_000, interval: 100 });
    const [run] = await runsOf(f, f.responder);
    await heartbeat.waitForRunExecutionDrain(run.id);
    return run;
  }

  /** The continuation's own wake, as the delivery pass sends it (execution-recovery-resolution.ts). */
  const continuationWake = (f: Fixture, recoveryActionId: string) => heartbeat.wakeup(f.assignee, { source: "automation",
    triggerDetail: "system", reason: "issue_recovery_action_restored", idempotencyKey: `execution-reconciliation:${recoveryActionId}`,
    payload: { issueId: f.issueId, recoveryActionId }, requestedByActorType: "system", requestedByActorId: "execution-recovery",
    contextSnapshot: { issueId: f.issueId, taskId: f.issueId, recoveryActionId, previousRunId: f.sourceRunId,
      retryOfRunId: f.sourceRunId, forceFreshSession: true, wakeReason: "issue_recovery_action_restored", source: "execution.reconciled" } });

  /**
   * The responder answered its card once. While the card is pending the task's continuation does not start, neither
   * by the delivery pass nor by the admission of its own wake (F26: a held run with an open card waits for the card,
   * whoever the card is addressed to). Once the card is answered the delivery pass starts it, once.
   */
  async function expectAnswerThenOneContinuation(f: Fixture, interactionId: string) {
    const answer = await settledResponderRun(f);
    expect(answer.contextSnapshot).toMatchObject({ issueId: f.issueId, wakeReason: "interaction_pending", interactionId });
    expect(answer.contextSnapshot).not.toHaveProperty("recoveryActionId");
    expect(executionsOf(f.responder)).toHaveLength(1);
    expect((await wakesOf(f, f.responder)).filter(wake => wake.reason === "issue_continuation_pending")).toHaveLength(0);
    // The responder's run did not take the task's continuation: it is still the assignee's to start.
    expect(await runsOf(f, f.assignee)).toHaveLength(0);
    expect((await continuationRecord(f))!.evidence).toMatchObject({ continuationDelivery: "pending" });
    // The card is still pending: the delivery pass keeps the continuation pending.
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    expect(await runsOf(f, f.assignee), await trace(f)).toHaveLength(0);
    const record = await continuationRecord(f);
    expect(record!.evidence).toMatchObject({ continuationDelivery: "pending" });
    // Its own wake, admitted while the card is pending, starts nothing either.
    expect(await continuationWake(f, record!.id)).toBeNull();
    expect(await runsOf(f, f.assignee), await trace(f)).toHaveLength(0);
    expect(executionsOf(f.assignee)).toHaveLength(0);
    expect((await continuationRecord(f))!.evidence).toMatchObject({ continuationDelivery: "pending" });
    // The card is answered: the next delivery pass starts the continuation, once.
    await db.update(issueThreadInteractions).set({ status: "accepted", resolvedAt: new Date() })
      .where(eq(issueThreadInteractions.id, interactionId));
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const continued = await runsOf(f, f.assignee);
    expect(continued, await trace(f)).toHaveLength(1);
    expect(continued[0]).toMatchObject({ retryOfRunId: f.sourceRunId,
      contextSnapshot: expect.objectContaining({ issueId: f.issueId, previousRunId: f.sourceRunId }) });
    expect((await continuationRecord(f))!.evidence).toMatchObject({ continuationDelivery: "delivered", continuationRunId: continued[0]!.id });
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    // Once the card is answered nothing holds the task: the stand-in turn leaves it in progress without a disposition,
    // and the product's own disposition repair (issue_disposition_repair) may wake the assignee after it. That is not
    // the continuation, which ran once.
    const continuations = (await runsOf(f, f.assignee)).filter(run => run.contextSnapshot?.recoveryActionId === record!.id);
    expect(continuations.map(run => run.id), await trace(f)).toEqual([continued[0]!.id]);
    expect((await runsOf(f, f.assignee)).filter(run => run.contextSnapshot?.wakeReason !== "issue_disposition_repair"),
      await trace(f)).toHaveLength(1);
    expect(await runsOf(f, f.responder), await trace(f)).toHaveLength(1);
  }

  it("the router's card to another role: that role answers it once, and the task's continuation runs once", async () => {
    const f = await seed();
    const host = buildHostServices(db, "worker-router-test", "worker-router-test", {
      forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }),
    } as any);
    try {
      const card = await host.issues.createInteraction({ companyId: f.companyId, issueId: f.issueId,
        interaction: { kind: "request_confirmation", addresseeAgentId: f.responder, resolverPolicy: "anyone",
          idempotencyKey: `interruption/${randomUUID()}`, title: "Executor run interrupted",
          payload: { version: 1, prompt: "The executor was interrupted. Keep the reservation or organize verification." } },
      } as any);
      await expectAnswerThenOneContinuation(f, card.id);
    } finally { host.dispose(); }
  });

  it("the replay after a pause of a card's wake to another role: that role answers it once, and the task's continuation runs once", async () => {
    const f = await seed();
    // A card addressed to the responder while it was paused: its wake was never recorded (STUDIO-0038).
    const [card] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee", createdByAgentId: f.assignee,
      requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", title: "Executor run interrupted",
      addresseeAgentId: f.responder, payload: { version: 1, prompt: "Keep the reservation or organize verification?" },
    }).returning();
    expect(await replayWakesMissedDuringPause(db, { companyId: f.companyId, agentId: f.responder, wakeup: heartbeat.wakeup as never }))
      .toEqual({ issues: 1, woken: 1 });
    const [replayed] = await wakesOf(f, f.responder);
    expect(replayed).toMatchObject({ requestedByActorType: "system", reason: "issue_wakes_missed_during_pause",
      payload: expect.objectContaining({ mutation: "interaction", interactionId: card!.id }) });
    await expectAnswerThenOneContinuation(f, card!.id);
  });

  /** A card on the task that waits for a person, as a role leaves it. */
  async function openCard(f: Fixture, addresseeAgentId: string | null = null) {
    const [card] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee", createdByAgentId: f.responder,
      requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", title: "Keep the reservation?", addresseeAgentId,
      payload: { version: 1, prompt: "Keep the reservation or organize verification?" } }).returning();
    return card!.id;
  }
  /** A comment on the task and the wake it sends to `agentId`, as the comment route does. */
  async function commentWake(f: Fixture, agentId: string, by: "person" | "role") {
    const commentId = randomUUID();
    const author = by === "person" ? { authorType: "user" as const, authorUserId: "responsible-user" }
      : { authorType: "agent" as const, authorAgentId: f.responder };
    await db.insert(issueComments).values({ id: commentId, companyId: f.companyId, issueId: f.issueId, ...author, body: "Go on from here." });
    const run = await heartbeat.wakeup(agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: f.issueId, commentId, mutation: "comment" }, requestedByActorType: by === "person" ? "user" : "agent",
      requestedByActorId: by === "person" ? "responsible-user" : f.responder,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, commentId, wakeCommentId: commentId, wakeReason: "issue_commented", source: "issue.comment" } });
    return { commentId, run };
  }

  it.each(["person", "role"] as const)("a comment of a %s while a card is open: the assignee does not start, and after the answer the continuation runs once with it", async (by) => {
    const f = await seed();
    const cardId = await openCard(f);
    const { commentId, run } = await commentWake(f, f.assignee, by);
    expect(run, await trace(f)).toBeNull();
    expect((await wakesOf(f, f.assignee)).map(wake => [wake.status, (wake.payload?.executionWait as { reason?: string } | undefined)?.reason]))
      .toEqual([["deferred_issue_execution", "decision_pending"]]);
    // Nor by the passes that look at saved messages and at recorded continuations, as long as the card is open.
    await heartbeat.resumeQueuedRuns();
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await heartbeat.resumeQueuedRuns();
    expect(await runsOf(f, f.assignee), await trace(f)).toHaveLength(0);
    expect(executionsOf(f.assignee)).toHaveLength(0);
    const record = await continuationRecord(f);
    expect(record!.evidence).toMatchObject({ continuationDelivery: "pending" });
    await db.update(issueThreadInteractions).set({ status: "accepted", resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, cardId));
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const continued = (await runsOf(f, f.assignee)).filter(row => row.contextSnapshot?.wakeReason !== "issue_disposition_repair");
    expect(continued, await trace(f)).toHaveLength(1);
    expect(continued[0]!.contextSnapshot).toMatchObject({ recoveryActionId: record!.id, previousRunId: f.sourceRunId });
    expect(continued[0]!.contextSnapshot?.wakeCommentIds).toContain(commentId);
    expect((await continuationRecord(f))!.evidence).toMatchObject({ continuationDelivery: "delivered", continuationRunId: continued[0]!.id });
  });

  it("a card of a person to another role while the continuation is pending: that role answers it, and the continuation is still the assignee's", async () => {
    const f = await seed();
    const cardId = await openCard(f, f.responder);
    // A message for the assignee meanwhile: the end of the other role's run does not start it either.
    expect((await commentWake(f, f.assignee, "person")).run).toBeNull();
    const run = await heartbeat.wakeup(f.responder, { source: "automation", triggerDetail: "system", reason: "interaction_pending",
      payload: { issueId: f.issueId, interactionId: cardId, mutation: "interaction" }, requestedByActorType: "user",
      requestedByActorId: "responsible-user", contextSnapshot: { issueId: f.issueId, taskId: f.issueId, interactionId: cardId,
        interactionKind: "request_confirmation", interactionStatus: "pending", wakeReason: "interaction_pending", source: "issue.interaction" } });
    expect(run, await trace(f)).not.toBeNull();
    await expectAnswerThenOneContinuation(f, cardId);
  });

  it("a system wake of the assignee itself is still coalesced into the pending continuation", async () => {
    const f = await seed();
    expect(await heartbeat.wakeup(f.assignee, { source: "automation", triggerDetail: "system", reason: "issue_continuation_needed",
      payload: { issueId: f.issueId }, requestedByActorType: "system", requestedByActorId: "idle-task-sweep",
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_continuation_needed" } })).toBeNull();
    expect((await wakesOf(f, f.assignee)).map(wake => [wake.status, wake.reason]))
      .toEqual([["skipped", "issue_continuation_pending"]]);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    expect(await runsOf(f, f.assignee)).toHaveLength(1);
  });
});
