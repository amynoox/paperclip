// STUDIO-0114: the named right `tasks:unblock` lets an agent the Board granted lift the holds on the tasks of its
// reporting line, through the real issue routes and the real authorization service, on an embedded PostgreSQL.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("tasks:unblock on the unblock routes", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-tasks-unblock-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(issueRecoveryActions);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(agentTaskSessions);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agentRuntimeState);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  // A CEO at the top, a CTO reporting to it, a coder reporting to the CTO; an outsider reports to no one.
  async function seedLine() {
    const companyId = randomUUID();
    const [ceoId, ctoId, coderId, outsiderId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const prefix = `UB${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Unblock Co", issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false });
    const agent = (id: string, name: string, role: string, reportsTo: string | null) => ({ id, companyId, name, role,
      status: "idle", reportsTo, adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(agents).values([
      agent(ceoId, "CEO", "ceo", null),
      agent(ctoId, "CTO", "cto", ceoId),
      agent(coderId, "Coder", "engineer", ctoId),
      agent(outsiderId, "Outsider", "engineer", null),
    ]);
    await db.insert(companyMemberships).values([ceoId, ctoId, coderId, outsiderId].map((principalId) => ({
      companyId, principalType: "agent", principalId, status: "active", membershipRole: "member" })));
    const issueFor = async (assigneeAgentId: string, n: number) => {
      const id = randomUUID();
      await db.insert(issues).values({ id, companyId, title: `Blocked task ${n}`, status: "blocked", priority: "medium",
        assigneeAgentId, issueNumber: n, identifier: `${prefix}-${n}` });
      return id;
    };
    const lineIssueId = await issueFor(coderId, 1);
    const outsiderIssueId = await issueFor(outsiderId, 2);
    return { companyId, ceoId, ctoId, coderId, outsiderId, lineIssueId, outsiderIssueId };
  }

  async function grantUnblock(companyId: string, agentId: string) {
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "agent", principalId: agentId,
      permissionKey: "tasks:unblock", scope: null, grantedByUserId: null });
  }

  function createApp(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    return app;
  }

  async function agentApp(companyId: string, agentId: string, issueId: string, permissions?: Record<string, unknown>) {
    if (permissions) await db.update(agents).set({ permissions }).where(eq(agents.id, agentId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running",
      startedAt: new Date(), contextSnapshot: { issueId } });
    return createApp({ type: "agent", agentId, companyId, runId, source: "agent_jwt" });
  }

  async function seedLivenessHold(companyId: string, sourceIssueId: string, ownerAgentId: string) {
    return issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId, kind: "issue_graph_liveness", ownerType: "agent", ownerAgentId,
      cause: "issue_graph_liveness", fingerprint: `graph-liveness:${randomUUID()}`,
      evidence: { latestIssueStatus: "blocked" }, nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
  }

  // The automatic no-replay disposition of a cut run: Board-only until now, the server re-verifies the evidence.
  async function seedReplayBlockedHold(companyId: string, sourceIssueId: string, assigneeAgentId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: assigneeAgentId, invocationSource: "manual",
      status: "failed", startedAt: new Date(Date.now() - 120_000), finishedAt: new Date(Date.now() - 60_000),
      contextSnapshot: { issueId: sourceIssueId } });
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId, kind: "active_run_watchdog", status: "resolved", outcome: "blocked",
      ownerType: "board", returnOwnerAgentId: assigneeAgentId, cause: "uncertain_external_action", fingerprint: runId,
      nextAction: "Preserve recorded work without replay.",
      evidence: { runId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
    }).returning();
    const body = { actionId: action!.id, outcome: "restored", sourceIssueStatus: "todo",
      executionReconciliation: { runId, providerStopped: true, actionOutcome: "not_performed",
        outcomeEvidence: "Provider receipts confirm the action was never submitted; the stopped process has no remaining effects." } };
    return { action: action!, body, runId };
  }

  async function seedCard(companyId: string, issueId: string, createdByAgentId: string,
    kind: "ask_user_questions" | "request_confirmation" = "ask_user_questions") {
    const [card] = await db.insert(issueThreadInteractions).values({ companyId, issueId, kind, status: "pending",
      createdByAgentId,
      payload: kind === "ask_user_questions"
        ? { version: 1, questions: [{ id: "next", prompt: "Which way next?", options: [{ id: "a", label: "A" }],
          selectionMode: "single", required: true }] } : { version: 1, prompt: "Go ahead?" },
    } as never).returning();
    return card!;
  }

  const actionRow = async (id: string) => (await db.select().from(issueRecoveryActions)
    .where(eq(issueRecoveryActions.id, id)))[0]!;
  const cardRow = async (id: string) => (await db.select().from(issueThreadInteractions)
    .where(eq(issueThreadInteractions.id, id)))[0]!;
  const resolve = (app: express.Express, issueId: string, body: Record<string, unknown>) =>
    request(app).post(`/api/issues/${issueId}/recovery-actions/resolve`).send(body);

  describe("recovery resolve outcomes cancelled and false_positive", () => {
    it.each(["cancelled", "false_positive"] as const)("lets the granted CEO settle %s on a task of its line, recorded under its name", async (outcome) => {
      const { companyId, ceoId, ctoId, lineIssueId } = await seedLine();
      await grantUnblock(companyId, ceoId);
      const hold = await seedLivenessHold(companyId, lineIssueId, ctoId);
      const res = await resolve(await agentApp(companyId, ceoId, lineIssueId), lineIssueId,
        { actionId: hold.id, outcome, sourceIssueStatus: "done", resolutionNote: "Lifted by the CEO." });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await actionRow(hold.id)).toMatchObject({
        status: outcome === "cancelled" ? "cancelled" : "resolved", outcome });
      const logged = await db.select().from(activityLog).where(eq(activityLog.action, "issue.recovery_action_resolved"));
      expect(logged.some((row) => row.actorType === "agent" && row.actorId === ceoId)).toBe(true);
    });

    it("lets a granted manager that is not the CEO settle a hold of its report", async () => {
      const { companyId, ctoId, coderId, lineIssueId } = await seedLine();
      await grantUnblock(companyId, ctoId);
      const hold = await seedLivenessHold(companyId, lineIssueId, coderId);
      const res = await resolve(await agentApp(companyId, ctoId, lineIssueId), lineIssueId,
        { actionId: hold.id, outcome: "cancelled", sourceIssueStatus: "done" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await actionRow(hold.id)).toMatchObject({ status: "cancelled" });
    });

    it("refuses the CEO without the grant, as before", async () => {
      const { companyId, ceoId, ctoId, lineIssueId } = await seedLine();
      const hold = await seedLivenessHold(companyId, lineIssueId, ctoId);
      const res = await resolve(await agentApp(companyId, ceoId, lineIssueId), lineIssueId,
        { actionId: hold.id, outcome: "cancelled", sourceIssueStatus: "done" });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Board access required");
      expect(await actionRow(hold.id)).toMatchObject({ status: "active", outcome: null });
    });

    it("refuses the granted CEO on a task whose assignee is outside its line", async () => {
      const { companyId, ceoId, outsiderId, outsiderIssueId } = await seedLine();
      await grantUnblock(companyId, ceoId);
      const hold = await seedLivenessHold(companyId, outsiderIssueId, outsiderId);
      const res = await resolve(await agentApp(companyId, ceoId, outsiderIssueId), outsiderIssueId,
        { actionId: hold.id, outcome: "false_positive", sourceIssueStatus: "done" });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("reporting line");
      expect(await actionRow(hold.id)).toMatchObject({ status: "active", outcome: null });
    });

    it("refuses a low-trust agent holding the grant", async () => {
      const { companyId, ctoId, coderId, lineIssueId } = await seedLine();
      await grantUnblock(companyId, ctoId);
      const hold = await seedLivenessHold(companyId, lineIssueId, coderId);
      const app = await agentApp(companyId, ctoId, lineIssueId, {
        trustPreset: LOW_TRUST_REVIEW_PRESET,
        authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId, projectIds: [randomUUID()] } },
      });
      const res = await resolve(app, lineIssueId, { actionId: hold.id, outcome: "cancelled", sourceIssueStatus: "done" });
      // The task is outside its low-trust boundary: the route answers as for a task it cannot see.
      expect([403, 404], JSON.stringify(res.body)).toContain(res.status);
      expect(await actionRow(hold.id)).toMatchObject({ status: "active", outcome: null });
    });
  });

  describe("execution reconciliation", () => {
    it("lets the granted CEO reconcile a replay-blocked hold with providerStopped; the task goes back to todo", async () => {
      const { companyId, ceoId, coderId, lineIssueId } = await seedLine();
      await grantUnblock(companyId, ceoId);
      const { action, body, runId } = await seedReplayBlockedHold(companyId, lineIssueId, coderId);
      const res = await resolve(await agentApp(companyId, ceoId, lineIssueId), lineIssueId, body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.issue.status).toBe("todo");
      const recorded = await actionRow(action.id);
      expect(recorded.evidence).not.toHaveProperty("automaticRecovery");
      expect(recorded.evidence).toMatchObject({ executionReconciliation: { runId }, continuationDelivery: "pending" });
    });

    it("refuses the same reconciliation without the grant", async () => {
      const { companyId, ceoId, coderId, lineIssueId } = await seedLine();
      const { action, body } = await seedReplayBlockedHold(companyId, lineIssueId, coderId);
      const res = await resolve(await agentApp(companyId, ceoId, lineIssueId), lineIssueId, body);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Board access required");
      expect(await actionRow(action.id)).toMatchObject({ status: "resolved", outcome: "blocked" });
    });

    it("refuses the granted CEO on a hold of a task outside its line", async () => {
      const { companyId, ceoId, outsiderId, outsiderIssueId } = await seedLine();
      await grantUnblock(companyId, ceoId);
      const { action, body } = await seedReplayBlockedHold(companyId, outsiderIssueId, outsiderId);
      const res = await resolve(await agentApp(companyId, ceoId, outsiderIssueId), outsiderIssueId, body);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(await actionRow(action.id)).toMatchObject({ status: "resolved", outcome: "blocked" });
    });

    it("keeps the controller attestation (controllerStopped, controllerAuthorityDigest) Board-only for a granted CEO", async () => {
      const { companyId, ceoId, coderId, lineIssueId } = await seedLine();
      await grantUnblock(companyId, ceoId);
      const { action, body } = await seedReplayBlockedHold(companyId, lineIssueId, coderId);
      const res = await resolve(await agentApp(companyId, ceoId, lineIssueId), lineIssueId, { ...body,
        executionReconciliation: { ...body.executionReconciliation, controllerStopped: true,
          controllerAuthorityDigest: "a".repeat(64) } });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Board access required");
      expect(await actionRow(action.id)).toMatchObject({ status: "resolved", outcome: "blocked" });
    });

    it("keeps the workspace branch repair Board-only for a granted CEO", async () => {
      const { companyId, ceoId, ctoId, lineIssueId } = await seedLine();
      await grantUnblock(companyId, ceoId);
      const hold = await seedLivenessHold(companyId, lineIssueId, ctoId);
      const res = await resolve(await agentApp(companyId, ceoId, lineIssueId), lineIssueId, {
        actionId: hold.id, outcome: "restored", sourceIssueStatus: "todo",
        workspaceBaseRef: { requestedRef: "main", branch: "master" },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Board access required");
      expect(await actionRow(hold.id)).toMatchObject({ status: "active", outcome: null });
    });

    it("keeps /retry Board-only for a granted CEO", async () => {
      const { companyId, ceoId, coderId, lineIssueId } = await seedLine();
      await grantUnblock(companyId, ceoId);
      await seedReplayBlockedHold(companyId, lineIssueId, coderId);
      const app = await agentApp(companyId, ceoId, lineIssueId);
      const res = await request(app).post(`/api/issues/${lineIssueId}/retry`)
        .send({ idempotencyKey: randomUUID(), observedRunId: null });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Board access required");
    });
  });

  describe("interaction cards", () => {
    it("lets the granted CEO cancel and skip a card on a task of its line, recorded under its name", async () => {
      const { companyId, ceoId, coderId, lineIssueId } = await seedLine();
      await grantUnblock(companyId, ceoId);
      const question = await seedCard(companyId, lineIssueId, coderId);
      const confirmation = await seedCard(companyId, lineIssueId, coderId, "request_confirmation");
      const app = await agentApp(companyId, ceoId, lineIssueId);
      const cancelled = await request(app).post(`/api/issues/${lineIssueId}/interactions/${question.id}/cancel`)
        .send({ reason: "Lifted by the CEO." });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(await cardRow(question.id)).toMatchObject({ status: "cancelled", resolvedByAgentId: ceoId });
      const skipped = await request(app).post(`/api/issues/${lineIssueId}/interactions/${confirmation.id}/skip`)
        .send({ reason: "Lifted by the CEO." });
      expect(skipped.status, JSON.stringify(skipped.body)).toBe(200);
      expect(await cardRow(confirmation.id)).toMatchObject({ status: "cancelled", resolvedByAgentId: ceoId });
      const logged = await db.select().from(activityLog).where(eq(activityLog.actorId, ceoId));
      expect(logged.map((row) => row.action)).toEqual(expect.arrayContaining([
        "issue.thread_interaction_cancelled", "issue.thread_interaction_skipped"]));
    });

    it("lets the granted CEO withdraw a card it neither created nor is assigned", async () => {
      const { companyId, ceoId, coderId, lineIssueId } = await seedLine();
      await grantUnblock(companyId, ceoId);
      const question = await seedCard(companyId, lineIssueId, coderId);
      const res = await request(await agentApp(companyId, ceoId, lineIssueId))
        .post(`/api/issues/${lineIssueId}/interactions/${question.id}/withdraw`).send({ reason: "Lifted by the CEO." });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      // A withdrawn question is recorded cancelled, under the CEO's name.
      expect(await cardRow(question.id)).toMatchObject({ status: "cancelled", resolvedByAgentId: ceoId });
    });

    it("refuses cancel, skip and withdraw without the grant, as before", async () => {
      const { companyId, ceoId, coderId, lineIssueId } = await seedLine();
      const question = await seedCard(companyId, lineIssueId, coderId);
      const app = await agentApp(companyId, ceoId, lineIssueId);
      for (const verb of ["cancel", "skip", "withdraw"]) {
        const res = await request(app).post(`/api/issues/${lineIssueId}/interactions/${question.id}/${verb}`).send({});
        expect(res.status, `${verb} ${JSON.stringify(res.body)}`).toBe(403);
      }
      expect(await cardRow(question.id)).toMatchObject({ status: "pending" });
    });

    it("refuses the granted CEO on a card of a task outside its line", async () => {
      const { companyId, ceoId, outsiderId, outsiderIssueId } = await seedLine();
      await grantUnblock(companyId, ceoId);
      const question = await seedCard(companyId, outsiderIssueId, outsiderId);
      const app = await agentApp(companyId, ceoId, outsiderIssueId);
      for (const verb of ["cancel", "skip", "withdraw"]) {
        const res = await request(app).post(`/api/issues/${outsiderIssueId}/interactions/${question.id}/${verb}`).send({});
        expect(res.status, `${verb} ${JSON.stringify(res.body)}`).toBe(403);
      }
      expect(await cardRow(question.id)).toMatchObject({ status: "pending" });
    });
  });
});
