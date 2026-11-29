// STUDIO-0110: a scheduled retry its gate cancelled before any dispatch is not a cut execution.
//
// Production, 28 Nov 2026, TR-3564. A comment woke the role, and its run succeeded and set the task `done`. Two
// seconds after that run started, a scheduled disposition repair was created; it never started, and the retry gate
// cancelled it as superseded (`issue_disposition_repair_superseded`, with its receipt). It was the task's newest run.
// When a comment reopened the task (`done` -> `todo`), the recovery took that repair as the task's run, held it as a
// cut execution (`legacy_execution_requires_reconciliation`), and blocked the task. The comment's wake waited behind
// the hold, and the Board's Retry from the hold waited for ever on the stop proof of a process that never existed
// (`process_identity_missing`). TR-579 and TR-3598 were left in the same state.
//
// The cases play it on real heartbeat runs with a stand-in adapter.
import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, heartbeatRunEvents, heartbeatRuns,
  issueComments, issueRecoveryActions, issues, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { legacyExecutionNeedsReconciliationWithEvidence, LEGACY_DISPOSITION_SUPPRESSION_KEY } from "../services/legacy-execution-recovery.js";
import { scheduledRetrySuppressionReceipt } from "../services/suppressed-scheduled-retry.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { appendHeartbeatRunEvent } from "../services/heartbeat-run-events.js";

const adapterType = "codex_local";
const support = await getEmbeddedPostgresTestSupport();
vi.setConfig({ testTimeout: 120_000 });

(support.supported ? describe : describe.skip)("a scheduled retry its gate cancelled before any dispatch is not a cut execution", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  type Launch = { issueId: string; runId: string; context: Record<string, unknown> };
  const launches: Launch[] = [];

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("suppressed-repair-");
    db = createDb(database.connectionString);
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async (input) => {
        launches.push({ issueId: String(input.context.issueId), runId: input.runId, context: input.context as Record<string, unknown> });
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} } as never;
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.status, "scheduled_retry"));
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    launches.length = 0;
  });
  afterAll(async () => {
    unregisterServerAdapter(adapterType);
    await database?.cleanup();
  });

  type RepairVariant = "receipt" | "started" | "process" | "execution_event" | "no_receipt" | "disposition_suppressed" | "person_cancelled";

  /** The task as TR-3564 was left: its run succeeded and set it done; the newest run is the cancelled repair. */
  async function seed(variant: RepairVariant = "receipt") {
    const companyId = randomUUID(), agentId = randomUUID(), reviewerId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Suppressed repair", issuePrefix: `S${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" }).onConflictDoNothing();
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Dev Unity", role: "engineer", status: "idle", adapterType, adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} },
      { id: reviewerId, companyId, name: "Quality Manager", role: "engineer", status: "idle", adapterType, adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Fix the export", status: "done", priority: "medium",
      assigneeAgentId: agentId, completedAt: new Date() });
    const now = Date.now();
    const [succeeded] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "automation",
      status: "succeeded", runtimeMode: "legacy", createdAt: new Date(now - 120_000), startedAt: new Date(now - 119_000),
      finishedAt: new Date(now - 60_000), contextSnapshot: { issueId, wakeReason: "issue_commented" },
      resultJson: { summary: "Fixed and set done." } } as never).returning();
    const cancelledAt = new Date(now - 100_000);
    const repairBase = { companyId, agentId, invocationSource: "automation", status: "cancelled", runtimeMode: "legacy",
      createdAt: new Date(now - 117_000), finishedAt: cancelledAt,
      contextSnapshot: { issueId, wakeReason: "issue_disposition_repair" } };
    const repairId = randomUUID(), bootId = randomUUID();
    const repairByVariant: Record<RepairVariant, Record<string, unknown>> = {
      receipt: { errorCode: "issue_disposition_repair_superseded",
        error: "Scheduled disposition repair suppressed because the source state changed or gained a durable path",
        resultJson: scheduledRetrySuppressionReceipt("issue_disposition_repair_superseded") },
      started: { errorCode: "issue_disposition_repair_superseded", startedAt: new Date(now - 116_000),
        resultJson: scheduledRetrySuppressionReceipt("issue_disposition_repair_superseded") },
      process: { errorCode: "issue_disposition_repair_superseded", processPid: 123456789,
        resultJson: scheduledRetrySuppressionReceipt("issue_disposition_repair_superseded") },
      execution_event: { errorCode: "issue_disposition_repair_superseded", nextEventSeq: 2,
        resultJson: scheduledRetrySuppressionReceipt("issue_disposition_repair_superseded") },
      no_receipt: { errorCode: "issue_disposition_repair_superseded", resultJson: null },
      disposition_suppressed: { errorCode: "legacy_disposition_repair_suppressed", controllerBootId: bootId, executionStage: "settled",
        resultJson: null, runnerProfileJson: { [LEGACY_DISPOSITION_SUPPRESSION_KEY]: { version: 1, runId: repairId,
          controllerBootId: bootId, providerDispatchStarted: false, reason: "source_changed" } } },
      person_cancelled: { errorCode: "cancelled", startedAt: new Date(now - 116_000), processPid: 123456789,
        resultJson: { cancelledByActorType: "user", cancelledByActorId: "responsible-user" } },
    };
    const [repair] = await db.insert(heartbeatRuns).values({ id: repairId, ...repairBase, ...repairByVariant[variant] } as never).returning();
    if (variant === "execution_event") await db.insert(heartbeatRunEvents).values({ companyId, runId: repair!.id, agentId,
      seq: 1, eventType: "adapter.invoke" });
    return { companyId, agentId, reviewerId, issueId, succeeded: succeeded!, repair: repair! };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;
  const runsOf = (f: Fixture) => db.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, f.agentId))).orderBy(asc(heartbeatRuns.createdAt));
  const holdsOf = (f: Fixture) => db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, f.companyId), eq(issueRecoveryActions.sourceIssueId, f.issueId),
    eq(issueRecoveryActions.cause, "legacy_execution_requires_reconciliation")));
  const taskOf = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const wakeNow = async (id: string) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0]!;
  const newRuns = async (f: Fixture) => (await runsOf(f)).filter(run => run.id !== f.succeeded.id && run.id !== f.repair.id);
  const state = async (f: Fixture) => JSON.stringify({
    launches: launches.filter(launch => launch.issueId === f.issueId).map(launch => launch.context.wakeReason ?? null),
    runs: (await runsOf(f)).map(run => [run.id.slice(0, 8), run.status, run.errorCode, (run.contextSnapshot as Record<string, unknown> | null)?.wakeReason ?? null]),
    wakes: (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))
      .map(wake => [wake.status, wake.reason, wake.error, (wake.payload as Record<string, unknown> | null)?.executionWait ?? null]),
    holds: (await holdsOf(f)).map(hold => [hold.kind, hold.status, hold.outcome]),
    task: [(await taskOf(f)).status],
  });

  /** The reviewer's comment reopens the task (`done` -> `todo`), as the comment route does, with its wake. */
  async function reopenByComment(f: Fixture) {
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorType: "agent",
      authorAgentId: f.reviewerId, body: "The export still drops the last row. Reopening." }).returning();
    await db.update(issues).set({ status: "todo", completedAt: null }).where(eq(issues.id, f.issueId));
    // The status change wakes the task's recovery.
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_reopened_via_comment",
      payload: { issueId: f.issueId, commentId: comment!.id, reopenedFrom: "done", mutation: "comment" },
      requestedByActorType: "agent", requestedByActorId: f.reviewerId,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, commentId: comment!.id, wakeCommentId: comment!.id,
        source: "issue.comment.reopen", wakeReason: "issue_reopened_via_comment", reopenedFrom: "done" } } as never);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const wake = (await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
      sql`${agentWakeupRequests.payload}->>'commentId' = ${comment!.id}`)))[0];
    return { comment: comment!, wake: wake! };
  }

  it("the repair's receipt with nothing of an execution is not a run to reconcile; the other runs keep their rule", async () => {
    const expected: Record<RepairVariant, boolean> = {
      receipt: false, started: true, process: true, execution_event: true, no_receipt: true,
      disposition_suppressed: false, person_cancelled: true,
    };
    for (const [variant, needs] of Object.entries(expected) as Array<[RepairVariant, boolean]>) {
      const f = await seed(variant);
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, f.repair), variant).toBe(needs);
    }
  });

  it("(a) the task reopened by a comment is not held: it stays todo and the comment's wake starts the role", async () => {
    const f = await seed();
    await reopenByComment(f);
    expect(await holdsOf(f), await state(f)).toHaveLength(0);
    expect((await taskOf(f)).status, await state(f)).not.toBe("blocked");
    await expectCommentRunStarted(f);
  });
  async function expectCommentRunStarted(f: Fixture) {
    const reopened = (await newRuns(f)).filter(run =>
      (run.contextSnapshot as Record<string, unknown> | null)?.wakeReason === "issue_reopened_via_comment");
    expect(reopened.map(run => run.status), await state(f)).toEqual(["succeeded"]);
    expect(launches.filter(launch => launch.runId === reopened[0]!.id), await state(f)).toHaveLength(1);
  }

  it.each(["process", "no_receipt"] as const)(
    "(c, e) the same repair with %s is still held when the task is reopened, and the comment's wake waits", async variant => {
      const f = await seed(variant);
      const { wake } = await reopenByComment(f);
      expect((await holdsOf(f)).map(hold => [hold.kind, hold.fingerprint]), await state(f))
        .toEqual([["active_run_watchdog", `legacy-execution:${f.repair.id}`]]);
      expect(await wakeNow(wake.id), await state(f)).toMatchObject({ status: "deferred_issue_execution" });
      expect((await wakeNow(wake.id)).payload?.executionWait).toMatchObject({ reason: "execution_recovery" });
      expect(launches.filter(launch => launch.issueId === f.issueId), await state(f)).toHaveLength(0);
    });

  it("(d) a run a person cancelled keeps today's rule on reopen: no hold, the role starts", async () => {
    const f = await seed("person_cancelled");
    await reopenByComment(f);
    expect(await holdsOf(f), await state(f)).toHaveLength(0);
    expect((await taskOf(f)).status, await state(f)).not.toBe("blocked");
    await expectCommentRunStarted(f);
  });

  /** The state TR-3564, TR-579 and TR-3598 were left in before the fix: the hold on the repair, settled `blocked`. */
  async function heldAsBefore(variant: RepairVariant = "receipt") {
    const f = await seed(variant);
    const [task] = await db.update(issues).set({ status: "blocked", completedAt: null }).where(eq(issues.id, f.issueId)).returning();
    const recordedAt = new Date().toISOString();
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${f.repair.id}`, status: "resolved", outcome: "blocked", resolvedAt: new Date(),
      nextAction: "Paperclip cannot prove which actions finished.", resolutionNote: "Paperclip cannot prove which actions finished.",
      evidence: { runId: f.repair.id,
        legacyCancellationBlock: { runId: f.repair.id, statusVersion: task!.statusVersion, previousStatus: "todo" },
        automaticRecovery: { policy: "preserve_without_replay_v1", runId: f.repair.id, replay: "blocked",
          actionOutcome: "unknown", recordedAt } } }).returning();
    // The settlement's own note on the run (not an execution event).
    await appendHeartbeatRunEvent(db as never, { companyId: f.companyId, agentId: f.agentId, runId: f.repair.id,
      eventType: "lifecycle", stream: "system", level: "warn", message: "Paperclip cannot prove which actions finished.",
      payload: { recoveryActionId: hold!.id, cause: hold!.cause } });
    return { ...f, hold: hold! };
  }

  it("(b) the Board's Retry from such a hold is admitted: the hold is settled, the task leaves blocked, one run starts", async () => {
    const f = await heldAsBefore();
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "responsible-user",
      observedRunId: f.repair.id, idempotencyKey: randomUUID() });
    expect(receipt, await state(f)).toMatchObject({ accepted: true, observedRunId: f.repair.id });
    await heartbeat.resumeTaskRetry(f.companyId, receipt.requestId!);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const admitted = await wakeNow(receipt.requestId!);
    expect(admitted, await state(f)).toMatchObject({ status: "coalesced" });
    // One run for the assignee, from the Retry; the disposition repairs after it come from the stand-in engine
    // setting no disposition when it ends.
    const started = (await newRuns(f)).filter(run =>
      (run.contextSnapshot as Record<string, unknown> | null)?.wakeReason !== "issue_disposition_repair");
    expect(started.map(run => run.id), await state(f)).toEqual([admitted.runId]);
    expect(started[0]!.contextSnapshot).toMatchObject({ wakeReason: "task_retry",
      explicitUserContinuation: { previousRunId: f.repair.id, taskRetryRequestId: receipt.requestId } });
    expect(launches.filter(launch => launch.issueId === f.issueId)[0]?.runId, await state(f)).toBe(admitted.runId);
    const [hold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.hold.id));
    expect(hold, await state(f)).toMatchObject({ status: "resolved", outcome: "cancelled" });
    expect(hold!.evidence).toMatchObject({ automaticRecovery: { replay: "explicit_user_continuation" } });
    expect((await taskOf(f)).status, await state(f)).not.toBe("blocked");
  });

  it("(b, e) the Retry from a hold on a cancelled repair without the receipt still waits for a stop proof", async () => {
    const f = await heldAsBefore("no_receipt");
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "responsible-user",
      observedRunId: f.repair.id, idempotencyKey: randomUUID() });
    expect(receipt, await state(f)).toMatchObject({ accepted: true, observedRunId: f.repair.id });
    await heartbeat.resumeTaskRetry(f.companyId, receipt.requestId!);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect(await wakeNow(receipt.requestId!), await state(f)).toMatchObject({ status: "deferred_issue_execution" });
    expect((await wakeNow(receipt.requestId!)).payload?.executionWait).toMatchObject({ reason: "process_identity_missing" });
    expect(await newRuns(f), await state(f)).toHaveLength(0);
    expect((await taskOf(f)).status).toBe("blocked");
  });
});
