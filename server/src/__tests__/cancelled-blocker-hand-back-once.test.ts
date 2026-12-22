import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const ADAPTER = "codex_local";
type Outcome = "spawn-success" | `refuse:${string}`;

(support.supported ? describe : describe.skip)("hand-back of a task left with cancelled blockers: bounded number of runs", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  // Per-issue outcome of every run until cleared. By default the engine process starts and the run succeeds.
  const stickyOutcome = new Map<string, Outcome>();
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-handback-cycle-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    await db.insert(authUsers).values({ id: "board-user", name: "Board", email: "board@example.test", emailVerified: true,
      createdAt: new Date(), updatedAt: new Date() });
    registerServerAdapter({
      type: ADAPTER, supportsLocalAgentJwt: false,
      execute: async (input) => {
        const issueId = String((input.context as any)?.issueId ?? "");
        const outcome = stickyOutcome.get(issueId) ?? "spawn-success";
        // The worker router refuses before any reservation: no process is started.
        if (outcome.startsWith("refuse:")) {
          return { exitCode: 1, signal: null, timedOut: false, errorCode: outcome.slice("refuse:".length), errorMessage: "Refused by the worker router" };
        }
        // The engine process starts: a real, already ended process (its stop is provable), as the adapters report it.
        const engine = spawnSync(process.execPath, ["-e", ""]);
        await input.onSpawn?.({ pid: engine.pid!, processGroupId: null, startedAt: new Date().toISOString() });
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType: ADAPTER, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 90_000);
  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(ADAPTER);
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID(), devId = randomUUID(), ctoId = randomUUID(), dev2Id = randomUUID();
    const taskId = randomUUID(), blockerId = randomUUID(), ctoTaskId = randomUUID(), ctoRunId = randomUUID();
    const prefix = `B${companyId.replaceAll("-", "").slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Blocked comment", issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "board-user" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "operator" });
    await db.insert(agents).values([
      { id: devId, companyId, name: "Dev", role: "engineer", status: "idle", adapterType: ADAPTER, adapterConfig: {}, permissions: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 2 } } },
      { id: ctoId, companyId, name: "CTO", role: "cto", status: "running", adapterType: ADAPTER, adapterConfig: {}, permissions: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true } } },
      { id: dev2Id, companyId, name: "Dev2", role: "engineer", status: "idle", adapterType: ADAPTER, adapterConfig: {}, permissions: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true } } },
    ]);
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Blocker", status: "todo", issueNumber: 1, identifier: `${prefix}-1`, responsibleUserId: "board-user" },
      { id: taskId, companyId, title: "Dev task", status: "todo", assigneeAgentId: devId, issueNumber: 2, identifier: `${prefix}-2`, responsibleUserId: "board-user" },
      { id: ctoTaskId, companyId, title: "CTO task", status: "in_progress", assigneeAgentId: ctoId, issueNumber: 3, identifier: `${prefix}-3`, responsibleUserId: "board-user" },
    ]);
    // The CTO writes from its own live run on its own task.
    await db.insert(heartbeatRuns).values({ id: ctoRunId, companyId, agentId: ctoId, invocationSource: "assignment",
      status: "running", startedAt: new Date(), contextSnapshot: { issueId: ctoTaskId } });
    await request(app(companyId)).patch(`/api/issues/${taskId}`).send({ blockedByIssueIds: [blockerId] }).expect(200);
    return { companyId, devId, ctoId, dev2Id, taskId, blockerId, ctoRunId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  function app(companyId: string, agentActor?: { agentId: string; runId: string }) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as any).actor = { type: agentActor ? "agent" : "board", ...(agentActor ? { ...agentActor, companyId } : {}),
        source: "session", userId: "board-user", companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "operator" }], isInstanceAdmin: false };
      next();
    });
    testApp.use("/api", issueRoutes(db, {} as any, {}));
    testApp.use(errorHandler);
    return testApp;
  }

  const agentRuns = (agentId: string, taskId: string) => db.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.agentId, agentId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${taskId}`));
  const devRuns = (f: { devId: string; taskId: string }) => agentRuns(f.devId, f.taskId);
  const runById = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0];
  const commentIdOf = async (taskId: string, body: string) =>
    (await db.select({ id: issueComments.id }).from(issueComments).where(and(eq(issueComments.issueId, taskId), eq(issueComments.body, body))))[0]!.id;
  // The admission's own skip of a comment wake.
  const admissionHeld = (f: { devId: string }, commentId: string) => db.select({ status: agentWakeupRequests.status, reason: agentWakeupRequests.reason })
    .from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.devId), sql`${agentWakeupRequests.payload}->>'commentId' = ${commentId}`));
  const cto = (f: Fixture) => app(f.companyId, { agentId: f.ctoId, runId: f.ctoRunId });
  const ctoComment = async (f: Fixture, body: string) => {
    await request(cto(f)).post(`/api/issues/${f.taskId}/comments`).send({ body }).expect(201);
    return commentIdOf(f.taskId, body);
  };
  // The Dev's work on the task is over: no queued, running or scheduled run, no pending wake, the task's execution
  // lock released (a comment merged into a live or pending run reaches that run and is not held).
  const taskQuiet = async (f: Fixture) => {
    const pending = async () => (await devRuns(f)).filter(run => ["queued", "running", "scheduled_retry"].includes(run.status)).length
      + (await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.devId),
        sql`${agentWakeupRequests.status} in ('queued', 'deferred_issue_execution')`))).length
      + ((await db.select({ lock: issues.executionRunId }).from(issues).where(eq(issues.id, f.taskId)))[0]?.lock ? 1 : 0);
    for (let attempt = 0; attempt < 120 && (await pending()) > 0; attempt += 1) {
      await db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(Date.now() - 1000) })
        .where(and(eq(heartbeatRuns.agentId, f.devId), eq(heartbeatRuns.status, "scheduled_retry")));
      await heartbeat.promoteDueScheduledRetries(new Date());
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    expect(await pending()).toBe(0);
  };
  // An agent comment written while the Dev's task is blocked and quiet: held at admission, no Dev run.
  const heldComment = async (f: Fixture, body: string) => {
    await taskQuiet(f);
    const id = await ctoComment(f, body);
    await expect.poll(() => admissionHeld(f, id), { timeout: 20_000 }).toEqual([{ status: "skipped", reason: "issue_dependencies_blocked" }]);
    return id;
  };
  // The first run of the agent on the task (after skipRunIds) whose context matches; waited until it ends.
  const runWhere = async (agentId: string, taskId: string, predicate: (run: typeof heartbeatRuns.$inferSelect) => boolean, skipRunIds: string[] = []) => {
    let found: typeof heartbeatRuns.$inferSelect | undefined;
    await expect.poll(async () => {
      found = (await agentRuns(agentId, taskId)).find(run => !skipRunIds.includes(run.id) && predicate(run));
      return Boolean(found);
    }, { timeout: 20_000 }).toBe(true);
    await heartbeat.drainActiveRunExecutions();
    return (await runById(found!.id))!;
  };
  const handedOver = (run: typeof heartbeatRuns.$inferSelect) => ((run.contextSnapshot as any)?.heldDependencyCommentIds ?? []) as string[];
  const carrying = (commentId: string) => (run: typeof heartbeatRuns.$inferSelect) => handedOver(run).includes(commentId);
  const setStatus = (f: { companyId: string }, issueId: string, status: string) =>
    request(app(f.companyId)).patch(`/api/issues/${issueId}`).send({ status }).expect(200);

  const CYCLES = 8;
  const rowsOf = (f: Fixture) => db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.devId),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${f.taskId}`));
  const count = async (f: Fixture) => ({
    paidRuns: (await devRuns(f)).filter(run => run.processStartedAt).length,
    backstopWakes: (await rowsOf(f)).filter(row => row.idempotencyKey?.startsWith("held-handover-backstop:")).length,
  });
  /** Moves the whole past of the task's assignee back by `ms`, as if the next recovery pass came that much later. */
  const age = async (f: Fixture, ms: number) => {
    const by = sql.raw(`interval '${ms} milliseconds'`);
    await db.execute(sql`update agent_wakeup_requests set requested_at = requested_at - ${by}, created_at = created_at - ${by},
      updated_at = updated_at - ${by}, finished_at = finished_at - ${by},
      payload = case when payload ? 'heldDependencyEventAt' then jsonb_set(payload, '{heldDependencyEventAt}',
        to_jsonb(to_char(((payload->>'heldDependencyEventAt')::timestamptz - ${by}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) else payload end
      where agent_id = ${f.devId}`);
    await db.execute(sql`update heartbeat_runs set created_at = created_at - ${by}, started_at = started_at - ${by},
      finished_at = finished_at - ${by}, updated_at = updated_at - ${by}, process_started_at = process_started_at - ${by},
      context_snapshot = case when context_snapshot ? 'heldDependencyHandoverAt' then jsonb_set(context_snapshot, '{heldDependencyHandoverAt}',
        to_jsonb(to_char(((context_snapshot->>'heldDependencyHandoverAt')::timestamptz - ${by}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) else context_snapshot end
      where agent_id = ${f.devId}`);
    await db.execute(sql`update issue_comments set created_at = created_at - ${by}, updated_at = updated_at - ${by} where issue_id = ${f.taskId}`);
  };
  /** The recovery queue's own pass on the task (heartbeat.ts, registerIssueStateRecoveryWork: `stranded`), `cycles` times. */
  const passes = async (f: Fixture, stepMs: number, cycles = CYCLES) => {
    const lines: Array<{ outcome: string | null; paidRuns: number; backstopWakes: number }> = [];
    for (let cycle = 1; cycle <= cycles; cycle += 1) {
      if (stepMs) await age(f, stepMs);
      const outcome = await heartbeat.reconcileHeldCommentHandover({ companyId: f.companyId, issueId: f.taskId });
      await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.taskId,
        skipExternalConversationSettlement: true, skipRelatedRecovery: true } as never);
      await new Promise(resolve => setTimeout(resolve, 300));
      await taskQuiet(f);
      lines.push({ outcome, ...(await count(f)) });
    }
    return lines;
  };
  const cancelledBlocker = async (status: string, options: { comment?: boolean } = {}) => {
    const f = await seed();
    await taskQuiet(f);
    await db.update(issues).set({ status }).where(eq(issues.id, f.taskId));
    const held = options.comment === false ? null : await heldComment(f, "Held because of the blocker.");
    await setStatus(f, f.blockerId, "cancelled");
    // STUDIO-0029: the route's own hand-back run.
    const first = await runWhere(f.devId, f.taskId, run => (run.contextSnapshot as any)?.cancelledBlockerIssueId === f.blockerId);
    expect(first.status).toBe("succeeded");
    if (held) expect(handedOver(first)).toEqual([held]);
    await taskQuiet(f);
    return f;
  };

  for (const status of ["in_review", "in_progress", "todo", "blocked"]) {
    for (const stepMs of [0, 60 * 60_000]) {
      it(`${status}, passes ${stepMs ? "one hour apart" : "right after each run"}: at most one hand-back by the backstop`, async () => {
        const f = await cancelledBlocker(status);
        const lines = await passes(f, stepMs);
        expect(lines.at(-1)!.backstopWakes).toBeLessThanOrEqual(1);
        expect(lines.at(-1)!.paidRuns).toBeLessThanOrEqual(2);
      }, 240_000);
    }
  }

  it("in_review, no comment held at all: at most one hand-back by the backstop", async () => {
    const f = await cancelledBlocker("in_review", { comment: false });
    const lines = await passes(f, 0);
    expect(lines.at(-1)!.backstopWakes).toBeLessThanOrEqual(1);
  }, 240_000);

  it("in_review, a person's comment after the hand-back: read by one run, then silence again", async () => {
    const f = await cancelledBlocker("in_review");
    await passes(f, 0, 3);
    const before = await count(f);
    await request(app(f.companyId)).post(`/api/issues/${f.taskId}/comments`).send({ body: "Any news?" }).expect(201);
    await new Promise(resolve => setTimeout(resolve, 1000));
    await taskQuiet(f);
    const lines = await passes(f, 0, 4);
    expect(lines.at(-1)!.paidRuns - before.paidRuns).toBeLessThanOrEqual(2);
    expect(lines.at(-1)!.paidRuns).toBe(lines.at(-2)!.paidRuns);
  }, 240_000);

  it("in_review, the hand-back run fails before its engine: the backstop still wakes again", async () => {
    const f = await seed();
    await taskQuiet(f);
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.taskId));
    const held = await heldComment(f, "Held, then handed back by refused runs first.");
    stickyOutcome.set(f.taskId, "refuse:router_group_participant_reserved");
    await setStatus(f, f.blockerId, "cancelled");
    await runWhere(f.devId, f.taskId, run => (run.contextSnapshot as any)?.cancelledBlockerIssueId === f.blockerId);
    await taskQuiet(f);
    stickyOutcome.delete(f.taskId);
    await db.update(issueRecoveryActions).set({ status: "resolved", outcome: "restored", resolvedAt: new Date() }).where(eq(issueRecoveryActions.sourceIssueId, f.taskId));
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.taskId));
    expect(await heartbeat.reconcileHeldCommentHandover({ companyId: f.companyId, issueId: f.taskId })).toBe("handed_back");
    expect((await runWhere(f.devId, f.taskId, carrying(held), [])).contextSnapshot).toBeTruthy();
    await taskQuiet(f);
    const lines = await passes(f, 0, 5);
    expect(lines.at(-1)!.paidRuns).toBe(lines.at(-3)!.paidRuns);
  }, 240_000);

  // The hand-back is told once, but not for ever: whatever is held afterwards calls for one more run.
  const heldAgain = (name: string, status: string, act: (f: Fixture) => Promise<unknown>) => it(`${status}, ${name}: one more hand-back, then silence`, async () => {
    const f = await cancelledBlocker(status);
    expect((await passes(f, 0, 3)).at(-1)!.outcome).toBe("already_handed_back");
    await age(f, 60 * 60_000);
    await act(f);
    await new Promise(resolve => setTimeout(resolve, 1500));
    await taskQuiet(f);
    const lines = await passes(f, 0, 4);
    expect(lines.filter(line => line.outcome === "handed_back")).toHaveLength(1);
    expect(lines.at(-1)!.outcome).toBe("already_handed_back");
    expect(lines.at(-1)!.paidRuns).toBe(lines.at(-3)!.paidRuns);
  }, 240_000);
  const patch = (f: Fixture, body: object) => request(app(f.companyId)).patch(`/api/issues/${f.taskId}`).send(body).expect(200);

  heldAgain("the board gives the task to another agent and back", "in_progress", async f => {
    await patch(f, { assigneeAgentId: f.dev2Id });
    await new Promise(resolve => setTimeout(resolve, 1500));
    await heartbeat.drainActiveRunExecutions();
    await patch(f, { assigneeAgentId: f.devId });
  });
  heldAgain("a person sends the review back to todo", "in_review", f => patch(f, { status: "todo" }));
  heldAgain("the same blocker reopened, a change held, then cancelled by a direct write", "in_review", async f => {
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.blockerId));
    await heartbeat.wakeup(f.devId, { source: "automation", triggerDetail: "system", reason: "issue_status_changed",
      payload: { issueId: f.taskId, mutation: "update" }, requestedByActorType: "user", requestedByActorId: "board-user",
      contextSnapshot: { issueId: f.taskId, source: "issue.status_change" } });
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, f.blockerId));
  });
  heldAgain("a due monitor held", "in_review", f => heartbeat.wakeup(f.devId, { source: "automation", triggerDetail: "system",
    reason: "issue_monitor_due", payload: { issueId: f.taskId, reviewPathLost: true }, requestedByActorType: "system",
    requestedByActorId: "issue_monitor", contextSnapshot: { issueId: f.taskId, source: "issue.monitor" } }));
});
