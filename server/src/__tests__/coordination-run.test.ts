// STUDIO-0191: a coordination run on an issue that still has unresolved blockers, through the real issue routes and the
// real run path, with a stand-in adapter whose "engine" calls the API as the run it is.
import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentWakeupRequests, agents, authUsers, automaticRunBrakes, companies, companyMemberships, createDb, heartbeatRuns, issueRelations,
  issueRecoveryActions, issueThreadInteractions, issues, principalPermissionGrants, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { deliverReconciledExecutions } from "../services/execution-recovery-resolution.js";
import { ensureFreshContinuation } from "../services/fresh-continuation-fallback.js";
import { automaticRunBrake } from "../services/recovery/automatic-run-brake.js";
import { COORDINATION_RUN_REQUESTED_ACTION, verifyCoordinationRunWake } from "../services/coordination-run.js";
import { COORDINATION_RUN_WAKE_REASON, carriesPluginBlockedWake, readCoordinationRun } from "../modules/run-dispatch/domain/wake-context.js";

const adapterType = "codex_local";
const REASON = "Choose how the character sits: by the front or by the side";

describe("the mark of a coordination run", () => {
  it("is read for the wake it is made for and for the server's retry of it, and keeps the wake apart", () => {
    const coordinationRun = { requestId: "r1", reason: REASON };
    expect(readCoordinationRun({ wakeReason: COORDINATION_RUN_WAKE_REASON, coordinationRun })).toEqual({ requestId: "r1" });
    expect(readCoordinationRun({ wakeReason: "transient_failure_retry", retryOfRunId: "x", coordinationRun })).toEqual({ requestId: "r1" });
    expect(readCoordinationRun({ wakeReason: "issue_assigned", coordinationRun })).toBeNull();
    expect(readCoordinationRun({ wakeReason: COORDINATION_RUN_WAKE_REASON })).toBeNull();
    expect(carriesPluginBlockedWake({ coordinationRun })).toBe(true);
    expect(carriesPluginBlockedWake({ wakeReason: COORDINATION_RUN_WAKE_REASON })).toBe(false);
  });
});

const support = await getEmbeddedPostgresTestSupport();
vi.setConfig({ testTimeout: 120_000 });

(support.supported ? describe : describe.skip)("a coordination run on an issue with an open blocker", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  type Launch = { issueId: string; runId: string; agentId: string; context: Record<string, unknown> };
  const launches: Launch[] = [];
  // What the stand-in engine does in a run of the issue; the result it returns, if any, replaces the plain success.
  const work = new Map<string, (launch: Launch) => Promise<void | Record<string, unknown>>>();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("coordination-run-");
    db = createDb(database.connectionString);
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async (input) => {
        const launch = { issueId: String(input.context.issueId), runId: input.runId, agentId: input.agent.id,
          context: input.context as Record<string, unknown> };
        launches.push(launch);
        const result = await work.get(launch.issueId)?.(launch);
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {}, ...result } as never;
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    launches.length = 0;
    work.clear();
  });
  afterAll(async () => {
    unregisterServerAdapter(adapterType);
    await database?.cleanup();
  });

  function app(actor: Record<string, unknown>) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
    server.use("/api", issueRoutes(db, {} as never, {}));
    server.use(errorHandler);
    return server;
  }
  const board = (companyId: string) => app({ type: "board", userId: "responsible-user", source: "local_implicit",
    companyIds: [companyId], isInstanceAdmin: true });

  // The follow-up of the CTO waits on the mission of the developer, as TR-7661 waits on TR-7664.
  async function seed(options: { followUpStatus?: string; blockerStatus?: string; ctoStatus?: string } = {}) {
    const companyId = randomUUID();
    const [ceoId, ctoId, devId, infraId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const [missionId, followUpId] = [randomUUID(), randomUUID()];
    const prefix = `C${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Coordination", issuePrefix: prefix, requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user" });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "owner" }).onConflictDoNothing();
    const agent = (id: string, name: string, role: string, reportsTo: string | null, status = "idle") => ({ id, companyId, name, role,
      reportsTo, status, adapterType, adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 2 } }, permissions: {} });
    await db.insert(agents).values([agent(ceoId, "CEO", "ceo", null), agent(ctoId, "CTO", "cto", ceoId, options.ctoStatus),
      agent(devId, "Dev", "engineer", ctoId), agent(infraId, "Infra", "general", ceoId)]);
    await db.insert(companyMemberships).values([ceoId, ctoId, devId, infraId].map((principalId) => ({
      companyId, principalType: "agent", principalId, status: "active", membershipRole: "member" })));
    await db.insert(issues).values([
      { id: missionId, companyId, title: "Mission", status: options.blockerStatus ?? "in_progress", priority: "medium",
        assigneeAgentId: devId, issueNumber: 1, identifier: `${prefix}-1` },
      { id: followUpId, companyId, title: "Follow-up", status: options.followUpStatus ?? "blocked", priority: "medium",
        assigneeAgentId: ctoId, issueNumber: 2, identifier: `${prefix}-2` },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: missionId, relatedIssueId: followUpId, type: "blocks" });
    return { companyId, ceoId, ctoId, devId, infraId, missionId, followUpId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;
  const issueOf = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
  const runsOf = (f: Fixture, issueId = f.followUpId) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))
    .orderBy(asc(heartbeatRuns.createdAt)).then((rows) => rows.filter((run) => (run.contextSnapshot as Record<string, unknown> | null)?.issueId === issueId));
  /** The agent, in a run of the mission that is over by now (its credentials name that run). */
  async function agentOnMission(f: Fixture, agentId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId, invocationSource: "automation", status: "succeeded",
      startedAt: new Date(), finishedAt: new Date(), contextSnapshot: { issueId: f.missionId } });
    return app({ type: "agent", agentId, companyId: f.companyId, runId, source: "agent_jwt" });
  }
  const ask = (server: ReturnType<typeof app>, f: Fixture, body: Record<string, unknown> = {}) =>
    request(server).post(`/api/issues/${f.followUpId}/coordination-run`).send({ reason: REASON, ...body });
  const card = (title: string) => ({ kind: "ask_user_questions", continuationPolicy: "wake_assignee", title,
    payload: { version: 1, questions: [{ id: "q", prompt: title, selectionMode: "single", required: true,
      options: [{ id: "a", label: "By the front" }, { id: "b", label: "By the side" }] }] } });
  async function settled(f: Fixture, count: number) {
    const state = async () => JSON.stringify((await runsOf(f)).map((run) => [run.status, run.errorCode, run.error]));
    await vi.waitFor(async () => expect(launches.filter((launch) => launch.issueId === f.followUpId).length, await state())
      .toBeGreaterThanOrEqual(count), { timeout: 30_000, interval: 100 });
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    return launches.filter((launch) => launch.issueId === f.followUpId);
  }
  async function nothingRan(f: Fixture) {
    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect(launches.filter((launch) => launch.issueId === f.followUpId)).toHaveLength(0);
    expect((await runsOf(f)).filter((run) => run.status !== "cancelled")).toHaveLength(0);
  }

  it("the assignee, woken on the mission, gets a run on its follow-up and asks its question there; mission and dependency are untouched", async () => {
    const f = await seed();
    const mission = await issueOf(f.missionId);
    // Today's refusal, kept: the question cannot be asked on the follow-up from the mission's run.
    const fromMission = await agentOnMission(f, f.ctoId);
    const refused = await request(fromMission).post(`/api/issues/${f.followUpId}/interactions`).send(card("Which side?"));
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain("sourceRunId must belong to the same issue");

    const answers: Array<{ status: number; body: unknown }> = [];
    work.set(f.followUpId, async (launch) => {
      if (launch.context.wakeReason !== COORDINATION_RUN_WAKE_REASON) return;
      const own = app({ type: "agent", agentId: launch.agentId, companyId: f.companyId, runId: launch.runId, source: "agent_jwt" });
      answers.push(await request(own).post(`/api/issues/${f.followUpId}/interactions`).send(card("Which side?")));
      answers.push(await request(own).post(`/api/issues/${f.followUpId}/checkout`)
        .send({ agentId: launch.agentId, expectedStatuses: ["todo", "blocked", "in_progress"] }));
    });
    const asked = await ask(fromMission, f);
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    expect(asked.body).toMatchObject({ assigneeAgentId: f.ctoId, unresolvedBlockerIssueIds: [f.missionId] });
    const [launch] = await settled(f, 1);
    expect(launch).toMatchObject({ runId: asked.body.runId, agentId: f.ctoId, context: { dependencyBlockedInteraction: true,
      wakeReason: COORDINATION_RUN_WAKE_REASON, coordinationRun: { requestId: asked.body.requestId, reason: REASON, requestedByAssignee: true } } });
    expect(answers[0]!.status, JSON.stringify(answers[0]!.body)).toBe(201);
    expect(answers[1]!.status, JSON.stringify(answers[1]!.body)).toBe(422);
    expect(JSON.stringify(answers[1]!.body)).toContain("blocked by unresolved blockers");

    expect(await issueOf(f.missionId)).toMatchObject({ status: mission.status, assigneeAgentId: f.devId,
      executionWorkspaceId: mission.executionWorkspaceId, executionRunId: mission.executionRunId });
    expect(await issueOf(f.followUpId)).toMatchObject({ assigneeAgentId: f.ctoId, checkoutRunId: null });
    expect(["blocked", "in_review"]).toContain((await issueOf(f.followUpId)).status);
    expect(await db.select().from(issueRelations).where(eq(issueRelations.relatedIssueId, f.followUpId))).toHaveLength(1);
    // The trace: who asked, from which run, why.
    const [trace] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.followUpId), eq(activityLog.action, COORDINATION_RUN_REQUESTED_ACTION)));
    expect(trace).toMatchObject({ id: asked.body.requestId, actorType: "agent", actorId: f.ctoId, details: { reason: REASON, assigneeAgentId: f.ctoId } });

    // The question now waits for a person: asking again for the same choice is refused, and names the card.
    await db.update(activityLog).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(activityLog.id, trace!.id));
    const [question] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.followUpId));
    const again = await ask(fromMission, f);
    expect(again.status).toBe(409);
    expect(again.body.details).toMatchObject({ code: "coordination_card_pending", interactions: [{ interactionId: question!.id }] });

    // The person's answer wakes the assignee on the follow-up, whose blocker is still open.
    const answered = await request(board(f.companyId)).post(`/api/issues/${f.followUpId}/interactions/${question!.id}/respond`)
      .send({ answers: [{ questionId: "q", optionIds: ["b"] }] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    const all = await settled(f, 2);
    expect(all[1]!.context).toMatchObject({ dependencyBlockedInteraction: true, interactionId: question!.id });
    expect(await issueOf(f.missionId)).toMatchObject({ status: "in_progress", assigneeAgentId: f.devId });
  });

  it("every other wake of the blocked follow-up stays held, before and after a coordination run", async () => {
    const f = await seed();
    const ordinary = () => heartbeat.wakeup(f.ctoId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.followUpId }, requestedByActorType: "system", requestedByActorId: "test",
      contextSnapshot: { issueId: f.followUpId, taskId: f.followUpId, wakeReason: "issue_assigned" } });
    await ordinary();
    await nothingRan(f);
    const asked = await ask(await agentOnMission(f, f.ctoId), f);
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    await settled(f, 1);
    await ordinary();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect(launches.filter((launch) => launch.issueId === f.followUpId)).toHaveLength(1);
    // A wake that carries the genuine mark for another reason, or for another agent, does not pass either.
    const mark = { coordinationRun: { requestId: asked.body.requestId } };
    const verify = (patch: Partial<Parameters<typeof verifyCoordinationRunWake>[1]> = {}) => verifyCoordinationRunWake(db, { companyId: f.companyId,
      issueId: f.followUpId, agentId: f.ctoId, contextSnapshot: { wakeReason: COORDINATION_RUN_WAKE_REASON, ...mark }, ...patch });
    expect(await verify()).toBe(true);
    expect(await verify({ contextSnapshot: { wakeReason: "issue_assigned", ...mark } })).toBe(false);
    expect(await verify({ agentId: f.devId })).toBe(false);
    expect(await verify({ issueId: f.missionId })).toBe(false);
    expect(await verify({ contextSnapshot: { wakeReason: COORDINATION_RUN_WAKE_REASON, coordinationRun: { requestId: randomUUID() } } })).toBe(false);
    await db.update(issues).set({ assigneeAgentId: f.devId }).where(eq(issues.id, f.followUpId));
    expect(await verify()).toBe(false);
  });

  it("the doors of the queue do not trust the mark: the same wake without a request is held", async () => {
    const f = await seed();
    await heartbeat.wakeup(f.ctoId, { source: "automation", triggerDetail: "system", reason: COORDINATION_RUN_WAKE_REASON,
      payload: { issueId: f.followUpId }, requestedByActorType: "agent", requestedByActorId: f.ctoId,
      contextSnapshot: { issueId: f.followUpId, taskId: f.followUpId, wakeReason: COORDINATION_RUN_WAKE_REASON,
        coordinationRun: { requestId: randomUUID(), reason: REASON } } });
    await nothingRan(f);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
    expect(wakes.map((wake) => [wake.status, wake.reason])).toEqual([["skipped", "issue_dependencies_blocked"]]);
  });

  it("a role that is not the assignee is refused, with or without a right elsewhere; a holder of tasks:unblock over the assignee and the Board pass", async () => {
    const f = await seed();
    for (const agentId of [f.devId, f.infraId, f.ceoId]) {
      const refused = await ask(await agentOnMission(f, agentId), f);
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    }
    // The right of a role that is not above the assignee opens nothing.
    const grant = (principalId: string) => db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "agent",
      principalId, permissionKey: "tasks:unblock", scope: null, grantedByUserId: null });
    await grant(f.infraId);
    expect((await ask(await agentOnMission(f, f.infraId), f)).status).toBe(403);
    await nothingRan(f);
    await grant(f.ceoId);
    const byManager = await ask(await agentOnMission(f, f.ceoId), f);
    expect(byManager.status, JSON.stringify(byManager.body)).toBe(202);
    const [launch] = await settled(f, 1);
    // It is the assignee's run, whoever asked.
    expect(launch).toMatchObject({ agentId: f.ctoId, context: { coordinationRun: { requestedByAssignee: false } } });
    const g = await seed();
    const byBoard = await ask(board(g.companyId), g);
    expect(byBoard.status, JSON.stringify(byBoard.body)).toBe(202);
    await settled(g, 1);
  });

  it("a card that waits for a person on the mission is named; the request passes once the caller says it is about another choice", async () => {
    const f = await seed();
    const interactionId = randomUUID();
    const pending = { companyId: f.companyId, issueId: f.missionId, kind: "ask_user_questions", status: "pending",
      continuationPolicy: "wake_assignee", payload: card("Which chair?").payload } as const;
    await db.insert(issueThreadInteractions).values([{ ...pending, id: interactionId },
      // A card addressed to a role is not a request to a person.
      { ...pending, id: randomUUID(), addresseeAgentId: f.ctoId }] as never);
    const server = await agentOnMission(f, f.ctoId);
    const refused = await ask(server, f);
    expect(refused.status).toBe(409);
    expect(refused.body.details.interactions).toEqual([expect.objectContaining({ interactionId, issueId: f.missionId })]);
    await nothingRan(f);
    const passed = await ask(server, f, { otherChoiceInteractionIds: [interactionId] });
    expect(passed.status, JSON.stringify(passed.body)).toBe(202);
    const [launch] = await settled(f, 1);
    expect(launch!.context).toMatchObject({ coordinationRun: { pendingInteractions: [{ interactionId }] } });
  });

  it.each([
    ["nothing blocks the issue", { blockerStatus: "done" }, "coordination_not_blocked"],
    ["the issue is closed", { followUpStatus: "done" }, "coordination_issue_status"],
    ["the issue is in the backlog", { followUpStatus: "backlog" }, "coordination_issue_status"],
    ["the assignee is paused", { ctoStatus: "paused" }, "coordination_assignee_not_invokable"],
  ])("refused when %s", async (_name, options, code) => {
    const f = await seed(options);
    const refused = await ask(board(f.companyId), f);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.details).toMatchObject({ code });
    expect(await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId))).toHaveLength(0);
    await nothingRan(f);
  });

  it("the run fails on a lost link: the server's retry of it still starts on the blocked issue", async () => {
    const f = await seed();
    let lost = true;
    work.set(f.followUpId, async () => {
      if (!lost) return;
      lost = false;
      return { exitCode: 1, errorCode: "router_provider_stop_unverified", errorMessage: "router provider stop unverified" };
    });
    expect((await ask(await agentOnMission(f, f.ctoId), f)).status).toBe(202);
    await settled(f, 1);
    const [scheduled] = (await runsOf(f)).filter((run) => run.status === "scheduled_retry");
    expect(scheduled, JSON.stringify((await runsOf(f)).map((run) => [run.status, run.errorCode]))).toBeDefined();
    await db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(Date.now() - 60_000) }).where(eq(heartbeatRuns.id, scheduled!.id));
    await heartbeat.promoteDueScheduledRetries();
    await heartbeat.resumeQueuedRuns();
    const [, retry] = await settled(f, 2);
    expect(retry!.context).toMatchObject({ dependencyBlockedInteraction: true, coordinationRun: { reason: REASON } });
    expect(await issueOf(f.followUpId)).toMatchObject({ assigneeAgentId: f.ctoId, checkoutRunId: null });
  });

  // The retries of the native runtime have a second gate at claim, which reads the blockers and the status again.
  it.each([
    ["native_resume_refused_continuation", "in_progress", true],
    ["native_resume_refused_continuation", "blocked", true],
    ["interrupted_preparation", "blocked", true],
    // The blockers are gone and the task is still blocked for another reason: no exemption, as for any replacement.
    ["native_resume_refused_continuation", "blocked", false],
  ] as const)("the server's retry for %s, on a follow-up in status %s with its blocker open: %s", async (reason, status, blockerOpen) => {
    const f = await seed({ followUpStatus: status });
    let lost = true;
    work.set(f.followUpId, async () => {
      if (!lost) return;
      lost = false;
      return { exitCode: 1, errorCode: "router_provider_stop_unverified", errorMessage: "router provider stop unverified" };
    });
    expect((await ask(await agentOnMission(f, f.ctoId), f)).status).toBe(202);
    await settled(f, 1);
    const [scheduled] = (await runsOf(f)).filter((run) => run.status === "scheduled_retry");
    expect(scheduled, JSON.stringify((await runsOf(f)).map((run) => [run.status, run.errorCode]))).toBeDefined();
    // The row as the native runtime writes it: same context and source run, its own reason (materializeNativeFreshSessionRetry).
    await db.update(heartbeatRuns).set({ scheduledRetryReason: reason, scheduledRetryAt: new Date(Date.now() - 60_000),
      contextSnapshot: { ...scheduled!.contextSnapshot as Record<string, unknown>, retryReason: reason, wakeReason: reason, forceFreshSession: true },
    }).where(eq(heartbeatRuns.id, scheduled!.id));
    await db.update(issues).set({ status }).where(eq(issues.id, f.followUpId));
    if (!blockerOpen) await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.missionId));
    await heartbeat.promoteDueScheduledRetries();
    await heartbeat.resumeQueuedRuns();
    if (!blockerOpen) {
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
      expect(launches.filter((launch) => launch.runId === scheduled!.id)).toHaveLength(0);
      expect((await runsOf(f)).find((run) => run.id === scheduled!.id)).toMatchObject({ status: "cancelled", errorCode: "issue_blocked" });
      return;
    }
    const [, retry] = await settled(f, 2);
    expect(retry).toMatchObject({ runId: scheduled!.id, context: { dependencyBlockedInteraction: true, coordinationRun: { reason: REASON } } });
    expect(await issueOf(f.followUpId)).toMatchObject({ assigneeAgentId: f.ctoId, checkoutRunId: null });
    expect(await issueOf(f.missionId)).toMatchObject({ status: "in_progress", assigneeAgentId: f.devId });
  });

  it("while the company's automatic runs are paused, a requested run starts; the server's retry of it waits and is not lost", async () => {
    const f = await seed();
    const now = new Date();
    await db.insert(automaticRunBrakes).values({ companyId: f.companyId, state: "open", openedAt: now, stateChangedAt: now,
      nextProbeAt: new Date(now.getTime() + 3_600_000) });
    automaticRunBrake.reset();
    let lost = true;
    work.set(f.followUpId, async () => {
      if (!lost) return;
      lost = false;
      return { exitCode: 1, errorCode: "router_provider_stop_unverified", errorMessage: "router provider stop unverified" };
    });
    expect((await ask(await agentOnMission(f, f.ctoId), f)).status).toBe(202);
    await settled(f, 1);
    const [scheduled] = (await runsOf(f)).filter((run) => run.status === "scheduled_retry");
    expect(scheduled, JSON.stringify((await runsOf(f)).map((run) => [run.status, run.errorCode]))).toBeDefined();
    const promote = async () => {
      await db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(Date.now() - 60_000) })
        .where(and(eq(heartbeatRuns.id, scheduled!.id), eq(heartbeatRuns.status, "scheduled_retry")));
      await heartbeat.promoteDueScheduledRetries();
      await heartbeat.resumeQueuedRuns();
    };
    await promote();
    const waiting = (await runsOf(f)).find((run) => run.id === scheduled!.id)!;
    expect(waiting, JSON.stringify([waiting.status, waiting.errorCode])).toMatchObject({ status: "queued", startedAt: null });
    expect(launches.filter((entry) => entry.issueId === f.followUpId)).toHaveLength(1);
    await db.update(automaticRunBrakes).set({ state: "closed", stateChangedAt: new Date(), openedAt: null, nextProbeAt: null })
      .where(eq(automaticRunBrakes.companyId, f.companyId));
    automaticRunBrake.reset();
    await promote();
    const [, retry] = await settled(f, 2);
    expect(retry).toMatchObject({ runId: scheduled!.id, context: { dependencyBlockedInteraction: true, coordinationRun: { reason: REASON } } });
    expect(await issueOf(f.followUpId)).toMatchObject({ assigneeAgentId: f.ctoId, checkoutRunId: null });
  });

  // The official fallback records a fresh continuation of a task whose run was cut. While that continuation has no run
  // yet, a system wake of the task is dropped (issue_continuation_pending) and a person's wake becomes the continuation.
  // The continuation itself waits for the blocker, so without an exception nothing could be asked until then.
  it.each([["the assignee", false], ["the Board", true]])("a recorded continuation waits for the blocker: the coordination run asked by %s starts, and the continuation is kept for after the blocker", async (_name, byBoard) => {
    const f = await seed({ blockerStatus: "done" });
    const sourceRunId = randomUUID(), finishedAt = new Date(Date.now() - 60_000);
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId: f.companyId, agentId: f.ctoId, runtimeMode: "legacy",
      invocationSource: "assignment", issueId: f.followUpId, status: "failed", errorCode: "process_lost",
      error: "Process lost -- server may have restarted; retrying once", startedAt: new Date(finishedAt.getTime() - 600_000), finishedAt,
      createdAt: new Date(finishedAt.getTime() - 660_000), responsibleUserId: "responsible-user",
      contextSnapshot: { issueId: f.followUpId, taskId: f.followUpId, wakeReason: "issue_assigned" },
      runnerProfileJson: { adapterDispatch: { adapterType } } });
    await db.update(issues).set({ blockedTransitionAt: finishedAt }).where(eq(issues.id, f.followUpId));
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.followUpId, kind: "active_run_watchdog",
      status: "active", ownerType: "board", returnOwnerAgentId: f.ctoId, cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${sourceRunId}`, nextAction: "Inspect the original failure.", maxAttempts: 3,
      createdAt: finishedAt, evidence: { runId: sourceRunId, originalFailureCode: "process_lost" } });
    expect(await ensureFreshContinuation(db, { companyId: f.companyId, runId: sourceRunId, trigger: "recovery_refused" }))
      .toMatchObject({ kind: "continued", delivery: "recorded" });
    const continuation = async () => (await db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.sourceIssueId, f.followUpId),
      sql`${issueRecoveryActions.evidence}->'freshContinuation' is not null`)))[0]!;
    expect((await continuation()).evidence).toMatchObject({ continuationDelivery: "pending" });
    // The blocker opens again before the continuation started.
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.missionId));
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, f.followUpId));

    const asked = await ask(byBoard ? board(f.companyId) : await agentOnMission(f, f.ctoId), f);
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const [launch] = await settled(f, 1);
    expect(launch).toMatchObject({ runId: asked.body.runId, context: { dependencyBlockedInteraction: true, coordinationRun: { reason: REASON } } });
    expect(launch!.context).not.toHaveProperty("recoveryActionId");
    // The bounded run is not the continuation, and the delivery pass does not take it for the task's next run.
    expect((await continuation()).evidence).toMatchObject({ continuationDelivery: "pending" });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    expect((await continuation()).evidence).toMatchObject({ continuationDelivery: "pending" });
    expect(launches.filter((entry) => entry.issueId === f.followUpId)).toHaveLength(1);
    // An ordinary system wake is still dropped, by the blocker or by the continuation.
    await heartbeat.wakeup(f.ctoId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned", payload: { issueId: f.followUpId },
      requestedByActorType: "system", requestedByActorId: "test", contextSnapshot: { issueId: f.followUpId, wakeReason: "issue_assigned" } });
    expect(launches.filter((entry) => entry.issueId === f.followUpId)).toHaveLength(1);
    // The blocker is done: the continuation starts, once, as itself, by the delivery pass or as a person's wake.
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.missionId));
    if (byBoard) {
      await heartbeat.wakeup(f.ctoId, { source: "on_demand", triggerDetail: "manual", reason: "issue_commented", payload: { issueId: f.followUpId },
        requestedByActorType: "user", requestedByActorId: "responsible-user",
        contextSnapshot: { issueId: f.followUpId, taskId: f.followUpId, wakeReason: "issue_commented" } });
      expect((await continuation()).evidence).toMatchObject({ continuationDeliveredByPersonRun: true });
    } else {
      await db.update(issueRecoveryActions).set({ evidence: sql`${issueRecoveryActions.evidence} - 'continuationDeliveryRetryAt'` })
        .where(eq(issueRecoveryActions.id, (await continuation()).id));
      await deliverReconciledExecutions(db, heartbeat.wakeup);
    }
    const record = await continuation();
    expect(record.evidence, JSON.stringify(record.evidence)).toMatchObject({ continuationDelivery: "delivered" });
    const continued = (await runsOf(f)).filter((run) => (run.contextSnapshot as Record<string, unknown>).recoveryActionId === record.id);
    expect(continued.map((run) => run.id)).toEqual([(record.evidence as Record<string, unknown>).continuationRunId]);
    expect(continued[0]!.contextSnapshot).not.toHaveProperty("coordinationRun");
  });

  it("one run at a time: two requests together start one run, and a request during a run of the issue is refused", async () => {
    const f = await seed();
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    work.set(f.followUpId, () => held);
    const server = await agentOnMission(f, f.ctoId);
    const both = await Promise.all([ask(server, f), ask(server, f)]);
    expect(both.map((response) => response.status).sort()).toEqual([202, 409]);
    await vi.waitFor(() => expect(launches).toHaveLength(1), { timeout: 30_000, interval: 100 });
    const during = await ask(server, f);
    expect(during.body.details).toMatchObject({ code: "coordination_run_active" });
    release();
    expect(await settled(f, 1)).toHaveLength(1);
  });
});
