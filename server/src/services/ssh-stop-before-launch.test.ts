import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { agents, agentWakeupRequests, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueComments,
  issueRecoveryActions, issues } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { agentExecutionsHaveStopped } from "./agent-execution-stop.js";
import { environmentService } from "./environments.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { heartbeatService } from "./heartbeat.js";
import { LEGACY_RECOVERY_CAUSE, settleCancelledLegacyPreparation } from "./legacy-execution-recovery.js";

// STUDIO-0209: production, 26 Dec 2026, TR-9054 (Infra Manager, codex_local over ssh). The owner answered a card at
// 06:46:30; the resumed run started at 06:46:33. The owner's next message, sent at 06:46:34, waited behind it, and its
// Send stopped the run at 06:46:41, one second after the run took its ssh lease and before it reached its engine. The
// lease was released at 06:46:46, but the settlement asked for a termination receipt that ssh never gives: the task
// was blocked and the message waited thirteen minutes, until the Board reconciled the run by hand.
describe("a run over ssh that Send stopped before its engine started", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("ssh-stop-before-launch-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  type Options = {
    run?: Partial<typeof heartbeatRuns.$inferInsert>;
    lease?: Partial<typeof environmentLeases.$inferInsert>;
    executionStarted?: boolean;
  };
  async function fixture(options: Options = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const commentId = randomUUID(), queueId = randomUUID();
    const finishedAt = new Date(Date.now() - 6_000);
    await db.insert(companies).values({ id: companyId, name: "Send during preparation", issuePrefix: `Q${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Infra Manager", role: "engineer", adapterType: "codex_local",
      status: "idle", adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "New machine", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, invocationSource: "automation",
      triggerDetail: "system", status: "cancelled", runtimeMode: "legacy", executionStage: "preparing",
      errorCode: "operator_interrupted", error: "Interrupted to send queued messages", contextSnapshot: { issueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } },
      startedAt: new Date(finishedAt.getTime() - 8_000), finishedAt,
      resultJson: {
        operatorInterrupted: true, interruptionSource: "issue_comment_interrupt", interruptedIssueId: issueId,
        interruptedByActorType: "user", interruptedByActorId: "board", queuedCommentInterruptQueueId: queueId,
        startupCancellation: { requestedAt: finishedAt.toISOString(), errorCode: "operator_interrupted", beforeNativeSelection: false },
        cancellation: { source: "queued_message", expected: true, initiator: { type: "user", id: "board" },
          reason: "Interrupted to send queued messages", recordedAt: finishedAt.toISOString() },
      },
      ...options.run });
    const [blocked] = await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId)).returning();
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      cause: LEGACY_RECOVERY_CAUSE, fingerprint: `legacy-execution:${runId}`, status: "active", ownerType: "board",
      returnOwnerAgentId: agentId, nextAction: "Reconcile the legacy execution.",
      evidence: { runId, originalFailureCode: "operator_interrupted",
        legacyCancellationBlock: { runId, statusVersion: blocked!.statusVersion, previousStatus: "in_progress" } } }).returning();
    const environment = await environmentService(db).ensureLocalEnvironment(companyId);
    await db.insert(environmentLeases).values({ companyId, environmentId: environment.id, heartbeatRunId: runId, issueId,
      provider: "ssh", providerLeaseId: `ssh://worker@worker:22/w/${runId}`, status: "expired", leasePolicy: "ephemeral",
      releasedAt: new Date(finishedAt.getTime() + 5_000), metadata: { agentId, driver: "ssh" }, ...options.lease });
    if (options.executionStarted) await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId, seq: 1,
      eventType: "adapter.invoke", stream: "system", level: "info", message: "adapter invoked" });
    await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorType: "user", authorUserId: "board",
      body: "The second message.", createdAt: new Date(finishedAt.getTime() - 7_000) });
    await db.insert(agentWakeupRequests).values({ id: queueId, companyId, agentId, source: "automation", triggerDetail: "system",
      reason: "issue_execution_deferred", status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: "board",
      payload: { issueId, commentId, queuedCommentInterrupt: { actorId: "board", requestedAt: finishedAt.toISOString() },
        _paperclipWakeContext: { issueId, wakeReason: "issue_commented", wakeCommentId: commentId, wakeCommentIds: [commentId] } } });
    // The agent is busy elsewhere: an admitted run stays queued instead of launching a provider.
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", contextSnapshot: { issueId: randomUUID() } });
    return { companyId, agentId, issueId, runId, commentId, queueId, holdId: hold!.id };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const run = async (f: Fixture) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0]!;
  const hold = async (f: Fixture) => (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.holdId)))[0]!;
  const task = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const settle = async (f: Fixture) => settleCancelledLegacyPreparation(db, { run: await run(f), providerDispatchStarted: false });
  /** What the executor does once the stopped run has unwound: settle it, then deliver the waiting message. */
  async function unwind(f: Fixture) {
    const settled = await settle(f);
    await heartbeatService(db).resumeQueuedCommentInterrupt(f.companyId, f.queueId);
    return settled;
  }

  it("clears the hold, gives the task its status back and delivers the message without the Board", async () => {
    const f = await fixture();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ runId: f.runId });
    expect(await unwind(f)).not.toBeNull();
    expect(await hold(f)).toMatchObject({ status: "resolved", outcome: "false_positive" });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect((await task(f)).status).toBe("in_progress");
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, f.queueId));
    expect(wake!.status, JSON.stringify(wake!.payload?.executionWait)).toBe("coalesced");
    const [successor] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, wake!.runId!), eq(heartbeatRuns.agentId, f.agentId)));
    expect(successor).toMatchObject({ status: "queued" });
    expect(successor!.contextSnapshot?.wakeCommentIds).toEqual([f.commentId]);
  });

  it("lets a later pause of the role conclude", async () => {
    const f = await fixture();
    await settle(f);
    expect((await run(f)).resultJson).toMatchObject({ executionRecovery: { providerWorkStarted: false },
      preDispatchCancellation: { version: 1, providerWorkStarted: false, source: "stopped_before_process_launch" } });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "running")));
    await db.update(agents).set({ status: "paused", lifecycleState: "pausing", pausedAt: new Date(Date.now() - 60_000) })
      .where(eq(agents.id, f.agentId));
    expect(await agentExecutionsHaveStopped(db, [f.agentId], { pauseStop: true })).toBe(true);
  });

  it.each<[string, Options]>([
    ["the ssh lease is still held", { lease: { status: "active", releasedAt: null } }],
    ["the ssh lease's cleanup failed", { lease: { status: "released", cleanupStatus: "failed" } }],
    ["the ssh lease waits for its cleanup", { lease: { status: "pending_cleanup" } }],
    ["another remote provider gave no termination receipt", { lease: { provider: "daytona", status: "released", cleanupStatus: "success" } }],
    ["the run was handed to its engine", { run: { usageJson: { budgetDispatch: { handedOffAt: new Date().toISOString() } } } }],
    ["a process was recorded", { run: { processPid: 2_000_000_000 } }],
    ["an execution-start event exists", { executionStarted: true }],
  ])("keeps the hold and the message when %s", async (_label, options) => {
    const f = await fixture(options);
    expect(await unwind(f)).toBeNull();
    expect(await hold(f)).toMatchObject({ status: "active" });
    expect((await task(f)).status).toBe("blocked");
    expect((await run(f)).resultJson).not.toHaveProperty("preDispatchCancellation");
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, f.queueId));
    expect(wake).toMatchObject({ status: "deferred_issue_execution", runId: null });
  });
});
