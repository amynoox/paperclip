// STUDIO-0186: closing the content of one finished run to every reader, and opening it again, through the real routes,
// the real authorization service and an embedded PostgreSQL.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  agentCommentary,
  agentRuntimeState,
  agents,
  companies,
  companyMemberships,
  companySkills,
  companySkillTestRuns,
  companySkillVersions,
  createDb,
  heartbeatRunAccessRestrictions,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  principalPermissionGrants,
  providerTraceRecords,
  toolApplications,
  toolCallEvents,
  toolConnections,
  toolInvocations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";
import { issueRoutes } from "../routes/issues.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { toolGatewayRoutes } from "../routes/tool-gateway.js";
import { activityService } from "../services/activity.js";
import { agentActionAuditService } from "../services/agent-action-audit.js";
import { companySkillService } from "../services/company-skills.js";
import { readCustomerSuccessResource } from "../services/customer-success-inspection.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { agentCommentaryReader } from "../services/agent-commentary-reader.js";
import { deleteAgentDependencies } from "../services/agent-deletion.js";
import { attentionService } from "../services/attention.js";
import { buildExecutionContinuation } from "../services/execution-continuation.js";
import { buildNativeSessionHandoff } from "../services/native-runtime/native-session-handoff.js";
import { providerTraceStore } from "../services/provider-trace-store.js";
import { priorRecoveryApiReceipt } from "../services/recovery-effect-receipts.js";
import { listToolCallProgress } from "../services/tool-call-progress.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { captureDecisionSnapshot, withoutGoogleWorkspaceContent } from "../services/decision-training.js";
import { agentsShowingRestrictedError, restrictedRunIds, runIsNotRestricted, withoutRestrictedRunErrors } from "../services/run-access-restrictions.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const SECRET = "text-the-run-should-not-have-written";

describeEmbeddedPostgres("restricting the content of a run", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let issueId: string;
  let runId: string;
  let siblingRunId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-restriction-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedRun(values: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({
      id, companyId, agentId, issueId, scopeKind: "issue", invocationSource: "manual", status: "failed",
      startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(Date.now() - 30_000),
      errorCode: "native_provider_model_rejected", error: SECRET, resultJson: { summary: SECRET }, nextAction: SECRET,
      livenessReason: SECRET, contextSnapshot: { issueId }, logBytes: 42, logSha256: "a".repeat(64),
      ...values,
    });
    await db.insert(heartbeatRunEvents).values({
      companyId, runId: id, agentId, seq: 1, eventType: "adapter.output", message: SECRET,
    });
    return id;
  }

  beforeEach(async () => {
    companyId = randomUUID();
    agentId = randomUUID();
    issueId = randomUUID();
    const prefix = `RR${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Restricted Co", issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "agent", principalId: agentId, status: "active", membershipRole: "member" },
      { companyId, principalType: "user", principalId: "member-1", status: "active", membershipRole: "member" },
      { companyId, principalType: "user", principalId: "viewer-1", status: "active", membershipRole: "viewer" },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Task", status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, issueNumber: 1, identifier: `${prefix}-1` });
    runId = await seedRun();
    siblingRunId = await seedRun();
  });

  function createApp(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", agentRoutes(db));
    app.use("/api", issueRoutes(db, {} as never));
    app.use("/api", toolAccessRoutes(db));
    app.use("/api", toolGatewayRoutes(db, createToolGatewayService(db, { toolActionSigningSecret: "test-signing-secret" })));
    app.use(errorHandler);
    return app;
  }

  const admin = () => createApp({ type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true });
  const person = (userId: string, membershipRole: string) => createApp({ type: "board", userId, source: "session",
    isInstanceAdmin: false, companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole }] });
  const role = () => createApp({ type: "agent", agentId, companyId, runId: siblingRunId, source: "agent_jwt" });
  const path = (id = runId) => `/api/heartbeat-runs/${id}/access-restriction`;
  const restrict = (app = admin(), id = runId, body: object = { reason: "It printed a private document" }) =>
    request(app).post(path(id)).send(body);
  const storedRun = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0];

  it("closes the run to its readers, an instance admin included, and leaves the task's other run readable", async () => {
    const before = await storedRun(runId);
    expect((await request(admin()).get(`/api/heartbeat-runs/${runId}`)).status).toBe(200);

    const closed = await restrict();
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body).toMatchObject({
      runId, restricted: true, changed: true,
      preserved: { log: { bytes: 42, sha256: "a".repeat(64) }, events: 1, providerTrace: null },
    });
    expect(closed.body.coverage.notCovered.length).toBeGreaterThan(0);
    expect(JSON.stringify(closed.body)).not.toContain(SECRET);

    for (const suffix of ["", "/events", "/log", "/workspace-operations", "/provider-trace"]) {
      const res = await request(admin()).get(`/api/heartbeat-runs/${runId}${suffix}`);
      expect(res.status, suffix).toBe(404);
      expect(res.text, suffix).not.toContain(SECRET);
    }
    expect((await request(admin()).get(`/api/heartbeat-runs/${siblingRunId}`)).status).toBe(200);
    expect((await request(admin()).get(`/api/heartbeat-runs/${siblingRunId}/events`)).status).toBe(200);

    // Nothing of the run changed.
    expect(await storedRun(runId)).toEqual(before);
    expect(await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId))).toHaveLength(1);
  });

  it("keeps the run's place in the lists without what it wrote", async () => {
    await restrict();
    await db.update(heartbeatRuns).set({ responsibleUserId: "member-1" }).where(eq(heartbeatRuns.id, runId));
    const list = await request(admin()).get(`/api/companies/${companyId}/heartbeat-runs`);
    expect(list.status).toBe(200);
    const rows = list.body as Array<{ id: string }>;
    expect(JSON.stringify(rows.filter((row) => row.id === runId))).not.toContain(SECRET);
    expect(rows.find((row) => row.id === runId)).toMatchObject({ status: "failed", responsibleUserId: "member-1" });

    const runs = await activityService(db).runsForIssue(companyId, issueId, null, undefined, undefined, { skipLivenessBackfill: true });
    const closed = runs.find((run) => run.runId === runId);
    expect(closed).toMatchObject({ status: "failed", accessRestricted: true, error: null, resultJson: null, nextAction: null });
    expect(JSON.stringify(closed)).not.toContain(SECRET);
    expect(JSON.stringify(runs.find((run) => run.runId === siblingRunId))).toContain(SECRET);
  });

  it("keeps a restricted run out of new and stored training examples", async () => {
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({ id: interactionId, companyId, issueId,
      kind: "request_confirmation", status: "pending", payload: { question: "Ship it?" } as never });
    await db.update(heartbeatRuns).set({ updatedAt: new Date(Date.now() - 30_000) }).where(eq(heartbeatRuns.companyId, companyId));
    const input = { companyId, issueId, sourceKind: "interaction", sourceId: interactionId } as unknown as
      Parameters<typeof captureDecisionSnapshot>[1];
    const stored = (await captureDecisionSnapshot(db, input)).snapshot;
    const runOf = (snapshot: unknown, id: string) =>
      JSON.stringify((snapshot as { runs: Array<{ id: string }> }).runs.find((run) => run.id === id));
    expect(runOf(stored, runId)).toContain(SECRET);

    await restrict();
    const fresh = (await captureDecisionSnapshot(db, input)).snapshot;
    const [exported] = await withoutGoogleWorkspaceContent(db, companyId, [
      { companyId, sourceKind: "interaction", sourceId: interactionId, snapshot: stored } as never,
    ]);
    for (const snapshot of [fresh, exported]) {
      expect(runOf(snapshot, runId)).toContain("runAccessRestricted");
      expect(runOf(snapshot, runId)).not.toContain(SECRET);
      expect(runOf(snapshot, siblingRunId)).toContain(SECRET);
    }
  });

  it("applies the same rule in SQL", async () => {
    await restrict();
    const open = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), runIsNotRestricted(heartbeatRuns.id)));
    expect(open).toEqual([{ id: siblingRunId }]);
    expect(await restrictedRunIds(db, [runId, siblingRunId, null, undefined])).toEqual(new Set([runId]));
  });

  it("closes a run that belongs to the company and to no task", async () => {
    const companyRunId = await seedRun({ issueId: null, scopeKind: "company", contextSnapshot: {} });
    expect((await request(admin()).get(`/api/heartbeat-runs/${companyRunId}`)).status).toBe(200);
    expect((await restrict(admin(), companyRunId)).status).toBe(200);
    expect((await request(admin()).get(`/api/heartbeat-runs/${companyRunId}`)).status).toBe(404);
  });

  it("asks a role for the named right, and never lets it lift", async () => {
    expect((await restrict(role())).status).toBe(403);
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "agent", principalId: agentId,
      permissionKey: "runs:restrict", scope: null, grantedByUserId: null });
    const closed = await restrict(role(), runId, { reason: "Private text", sourceIssueId: issueId });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.history[0]).toMatchObject({ restrictedByAgentId: agentId, restrictedByRunId: siblingRunId,
      restrictedByUserId: null, sourceIssueId: issueId });
    expect((await request(role()).get(path())).body.restricted).toBe(true);
    expect((await request(role()).post(`${path()}/lift`).send({ reason: "Done" })).status).toBe(403);
    expect((await restrictedRunIds(db, [runId])).size).toBe(1);
  });

  it("lets a member restrict, not a viewer, and only an instance admin lift", async () => {
    expect((await restrict(person("viewer-1", "viewer"))).status).toBe(403);
    expect((await restrict(person("member-1", "member"))).status).toBe(200);
    expect((await request(person("member-1", "member")).post(`${path()}/lift`).send({ reason: "Done" })).status).toBe(403);
    expect((await request(admin()).post(`${path()}/lift`).send({ reason: "Checked, nothing private" })).status).toBe(200);
  });

  it("opens the run again when lifted, keeps the record, and can close it a second time", async () => {
    await restrict();
    const again = await restrict();
    expect(again.body).toMatchObject({ changed: false, restricted: true });
    expect(again.body.history).toHaveLength(1);

    const lifted = await request(admin()).post(`${path()}/lift`).send({ reason: "Checked" });
    expect(lifted.body).toMatchObject({ changed: true, restricted: false });
    expect(lifted.body.history[0]).toMatchObject({ liftReason: "Checked", liftedByUserId: "local-board" });
    expect((await request(admin()).get(`/api/heartbeat-runs/${runId}/events`)).status).toBe(200);
    expect((await request(admin()).post(`${path()}/lift`).send({ reason: "Checked" })).body.changed).toBe(false);

    expect((await restrict()).body.history).toHaveLength(2);
    const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, runId));
    expect(activity.map((row) => row.action).sort()).toEqual([
      "heartbeat_run.access_restricted", "heartbeat_run.access_restricted", "heartbeat_run.access_restriction_lifted",
    ]);
    expect(JSON.stringify(activity)).not.toContain("private document");
  });

  it("gives one restriction to gestures made together", async () => {
    const results = await Promise.all([restrict(), restrict(), restrict()]);
    expect(results.map((res) => res.status)).toEqual([200, 200, 200]);
    expect(results.filter((res) => res.body.changed)).toHaveLength(1);
    expect(await db.select().from(heartbeatRunAccessRestrictions)
      .where(eq(heartbeatRunAccessRestrictions.runId, runId))).toHaveLength(1);
  });

  it("refuses a run that is still going, a missing reason and an unknown source task", async () => {
    const liveRunId = await seedRun({ status: "running", finishedAt: null });
    expect((await restrict(admin(), liveRunId)).status).toBe(409);
    expect((await restrict(admin(), runId, { reason: "  " })).status).toBe(400);
    expect((await restrict(admin(), runId, { reason: "Private", sourceIssueId: randomUUID() })).status).toBe(404);
    expect((await restrict(admin(), randomUUID())).status).toBe(404);
    expect((await restrictedRunIds(db, [runId, liveRunId])).size).toBe(0);
  });

  it("refuses another company", async () => {
    const outsider = createApp({ type: "board", userId: "other", source: "session", isInstanceAdmin: false,
      companyIds: [], memberships: [] });
    expect([403, 404]).toContain((await restrict(outsider)).status);
    expect((await restrictedRunIds(db, [runId])).size).toBe(0);
  });

  it("does not delete the provider trace of a restricted run", async () => {
    await db.insert(providerTraceRecords).values({ companyId, runId, status: "complete", provider: "codex",
      traceRef: `traces/${runId}`, digest: "b".repeat(64), requestedBy: "local-board", expiresAt: new Date(Date.now() + 3_600_000) } as never);
    const closed = await restrict();
    expect(closed.body.preserved.providerTrace).toMatchObject({ provider: "codex", digest: "b".repeat(64), deletedAt: null });
    expect((await request(admin()).delete(`/api/heartbeat-runs/${runId}/provider-trace`)).status).toBe(409);
    const [trace] = await db.select().from(providerTraceRecords).where(eq(providerTraceRecords.runId, runId));
    expect(trace!.deletedAt).toBeNull();
  });

  it("keeps the run's error off the agent and out of the inbox", async () => {
    await db.update(heartbeatRuns).set({ createdAt: new Date(Date.now() - 3_600_000) }).where(eq(heartbeatRuns.id, siblingRunId));
    await db.update(heartbeatRuns).set({ error: "another failure" }).where(eq(heartbeatRuns.id, siblingRunId));
    await db.update(agents).set({ status: "error", errorReason: SECRET }).where(eq(agents.id, agentId));
    await db.insert(agentRuntimeState).values({ agentId, companyId, adapterType: "codex_local", lastRunId: runId, lastError: SECRET });
    const inbox = async () => JSON.stringify(await attentionService(db).list(companyId, { userId: "local-board" }));
    const pages = [`/api/agents/${agentId}`, `/api/companies/${companyId}/agents`, `/api/agents/${agentId}/runtime-state`];
    for (const page of pages) expect((await request(admin()).get(page)).text, page).toContain(SECRET);
    expect(await inbox()).toContain(SECRET);

    await restrict();
    for (const page of pages) {
      const res = await request(admin()).get(page);
      expect(res.status, page).toBe(200);
      expect(res.text, page).not.toContain(SECRET);
    }
    expect(await inbox()).not.toContain(SECRET);
    // The stored line is untouched: lifting shows it again.
    await request(admin()).post(`${path()}/lift`).send({ reason: "Checked" });
    expect((await request(admin()).get(pages[0]!)).text).toContain(SECRET);
  });

  it("does not repeat the run to a later run or in its commentary", async () => {
    await db.update(heartbeatRuns).set({ status: "succeeded", error: null }).where(eq(heartbeatRuns.companyId, companyId));
    await db.update(heartbeatRuns).set({ resultJson: { summary: "sibling summary" } }).where(eq(heartbeatRuns.id, siblingRunId));
    await db.insert(agentCommentary).values({ companyId, agentId, runId, issueId, kind: "suggestion", body: SECRET,
      idempotencyKey: "one", payloadHash: "hash" });
    const handoff = () => buildNativeSessionHandoff({ db, companyId, issueId, agentId, before: new Date() });
    const commentary = async () => JSON.stringify(await agentCommentaryReader(db).list(companyId, { limit: 10, offset: 0 } as never, sql`true`));
    expect(await handoff()).toContain(SECRET);
    expect(await commentary()).toContain(SECRET);
    const continuation = async () => (await buildExecutionContinuation({ db, companyId, issueId, agentId,
      context: { issueId, retryOfRunId: runId }, summary: null, exposeLowTrustRaw: false })).completedWork;
    expect(await continuation()).toBe(SECRET);

    await restrict();
    expect(await continuation()).toBeNull();
    expect(await handoff()).not.toContain(SECRET);
    expect(await handoff()).toContain("sibling summary");
    expect(await commentary()).not.toContain(SECRET);
  });

  it("tells a later run how each call of the run ended, without what it returned", async () => {
    const receipt = (operationId: string, result: Record<string, unknown>) => ({ state: "completed", operationId, result });
    await db.update(heartbeatRuns).set({ resultJson: { apiToolReceipts: {
      done: receipt("createIssue", { ok: true, status: 201, operationId: "createIssue", data: { title: SECRET } }),
      refused: receipt("updateIssue", { ok: false, status: 409, error: SECRET, data: { message: SECRET } }),
      unknown: receipt("addComment", { ok: false, status: null, error: "api_outcome_unknown", outcome: "unknown", guidance: SECRET }),
      failed: receipt("createDocument", { outcome: "failed", message: SECRET }),
      odd: receipt("createLabel", { ok: SECRET, status: SECRET, outcome: SECRET }),
    } } }).where(eq(heartbeatRuns.id, runId));
    const actions = async () => (await buildExecutionContinuation({ db, companyId, issueId, agentId,
      context: { issueId, retryOfRunId: runId }, summary: null, exposeLowTrustRaw: false })).completedActions ?? [];
    expect(JSON.stringify(await actions())).toContain(SECRET);

    await restrict();
    const closed = await actions();
    expect(JSON.stringify(closed)).not.toContain(SECRET);
    const contentRestricted = true;
    expect(Object.fromEntries(closed.map((action) => [action.receiptId, action.result]))).toEqual({
      done: { ok: true, status: 201, contentRestricted },
      refused: { ok: false, status: 409, contentRestricted },
      unknown: { ok: false, status: null, outcome: "unknown", contentRestricted },
      failed: { outcome: "failed", contentRestricted },
      odd: { contentRestricted },
    });
  });

  it("does not delete an agent whose run is restricted", async () => {
    await restrict();
    await expect(deleteAgentDependencies(db, companyId, agentId)).rejects.toMatchObject({ status: 409 });
    expect(await storedRun(runId)).toBeTruthy();
  });

  it("refuses the deletion of the trace in the store itself", async () => {
    await db.insert(providerTraceRecords).values({ companyId, runId, status: "complete", provider: "codex",
      traceRef: `traces/${runId}`, digest: "b".repeat(64), requestedBy: "local-board", expiresAt: new Date(Date.now() + 3_600_000) } as never);
    await restrict();
    await expect(providerTraceStore(db).remove(runId, companyId)).rejects.toMatchObject({ status: 409 });
  });

  it("lets an instance admin restrict a run of someone else's personal conversation, without opening it", async () => {
    const conversationId = randomUUID();
    await db.insert(issues).values({ id: conversationId, companyId, title: "Chat", status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: "member-1", conversationState: "waiting",
      issueNumber: 2, identifier: `RC${companyId.slice(0, 6)}-2` } as never);
    const personalRunId = await seedRun({ issueId: conversationId, contextSnapshot: { issueId: conversationId } });
    const other = createApp({ type: "board", userId: "admin-2", source: "session", isInstanceAdmin: true, companyIds: [companyId],
      memberships: [{ companyId, status: "active", membershipRole: "owner" }] });
    expect((await restrict(other, personalRunId)).status).toBe(200);
    expect((await request(other).get(`/api/heartbeat-runs/${personalRunId}`)).status).toBe(404);
  });

  it("keeps the tool calls of the run in the audit, without what they carried", async () => {
    const [application] = await db.insert(toolApplications).values({ companyId, name: "Mailbox", type: "mcp_http" } as never).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: application!.id, name: "Mailbox",
      uid: randomUUID(), transport: "mcp_remote", status: "active", enabled: true } as never).returning();
    for (const id of [runId, siblingRunId]) {
      const text = { summary: id === runId ? SECRET : "sibling-call-text" } as never;
      const [call] = await db.insert(toolInvocations).values({ companyId, agentId, issueId, runId: id, connectionId: connection!.id,
        applicationId: application!.id, toolName: "read_mail", status: "failed", argumentsSummary: text, resultSummary: text,
        errorMessage: id === runId ? SECRET : "sibling-call-text", completedAt: new Date(),
        progress: { progress: 1, message: id === runId ? SECRET : "sibling-call-text", updatedAt: new Date().toISOString() } as never }).returning();
      await db.insert(toolCallEvents).values({ companyId, eventType: "call_failed", agentId, issueId, runId: id, invocationId: call!.id,
        connectionId: connection!.id, applicationId: application!.id, toolName: "read_mail", outcome: "error", argumentsSummary: text,
        requestSummary: text, resultSummary: text, metadata: text, errorMessage: id === runId ? SECRET : "sibling-call-text" } as never);
    }
    const pages = [`/api/tool-gateway/audit?companyId=${companyId}`, `/api/tool-connections/${connection!.id}/activity`];
    const decisions = `/api/companies/${companyId}/tools/runs/${runId}/decisions`;
    const progress = async () => JSON.stringify(await listToolCallProgress(db, companyId, issueId));
    for (const page of pages) expect((await request(admin()).get(page)).text, page).toContain(SECRET);
    expect((await request(admin()).get(decisions)).status).toBe(200);
    expect(await progress()).toContain(SECRET);

    await restrict();
    for (const page of pages) {
      const res = await request(admin()).get(page);
      expect(res.status, page).toBe(200);
      expect(res.text, page).not.toContain(SECRET);
      expect(res.text, page).toContain("sibling-call-text");
      // The call itself is still listed.
      expect(res.text, page).toContain(runId);
    }
    expect((await request(admin()).get(decisions)).status).toBe(404);
    expect((await request(admin()).get(decisions.replace(runId, siblingRunId))).status).toBe(200);
    expect(await progress()).not.toContain(SECRET);
    expect(await progress()).toContain(runId);
  });

  it("tells a retry that the earlier call was applied, without its saved answer", async () => {
    const receipt = { operationId: "PATCH /api/issues/{id}", digest: "same-call", state: "completed",
      result: { ok: true, status: 200, data: { title: SECRET } } };
    await db.update(heartbeatRuns).set({ resultJson: { apiToolReceipts: { receipt } } }).where(eq(heartbeatRuns.id, runId));
    const retryId = await seedRun({ status: "running", finishedAt: null, retryOfRunId: runId, resultJson: null });
    const earlier = () => priorRecoveryApiReceipt(db, { companyId, issueId, runId: retryId,
      operationId: receipt.operationId, digest: receipt.digest });
    expect(await earlier()).toEqual(receipt);

    await restrict();
    expect(await earlier()).toMatchObject({ state: "completed", result: { ok: true, status: 200, outcome: "applied" } });
    expect(JSON.stringify(await earlier())).not.toContain(SECRET);
  });

  it("leaves the error line to a later run that failed with the same words", async () => {
    const shown = [{ id: agentId, errorReason: SECRET }];
    await db.insert(agentRuntimeState).values({ agentId, companyId, adapterType: "codex_local", lastRunId: siblingRunId });
    await restrict();
    expect([...await agentsShowingRestrictedError(db, shown)]).toEqual([]);
    await db.update(heartbeatRuns).set({ error: "another failure" }).where(eq(heartbeatRuns.id, siblingRunId));
    expect([...await agentsShowingRestrictedError(db, shown)]).toEqual([agentId]);
    // Without any runtime state the text alone decides.
    await db.delete(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId));
    expect([...await agentsShowingRestrictedError(db, shown)]).toEqual([agentId]);
  });

  it("keeps the run's error out of the activity of its environment", async () => {
    const released = (id: string, action = "environment.lease_released") => ({ companyId, actorType: "system" as const,
      actorId: "heartbeat", agentId, runId: id, action, entityType: "environment", entityId: "environment-1",
      details: { leaseId: "lease-1", failureReason: SECRET } });
    await db.insert(activityLog).values([released(runId), released(siblingRunId), released(runId, "environment.other")]);
    const lists = {
      activity: async () => activityService(db).list({ companyId }),
      audit: async () => (await agentActionAuditService(db).list({ companyId, limit: 50 })).items,
      inspection: async () => ((await readCustomerSuccessResource(db, {} as never, { operation: "list", resource: "activity",
        companyId, limit: 50 } as never)) as { items: Array<{ action: string; runId: string | null; details: unknown }> }).items,
      plugin: async () => withoutRestrictedRunErrors(db, await db.select().from(activityLog).where(eq(activityLog.companyId, companyId))),
    };
    const shown = async (list: () => Promise<Array<{ action: string; runId: string | null; details: unknown }>>, id: string) =>
      (await list()).find((row) => row.action === "environment.lease_released" && row.runId === id)?.details;
    for (const [name, list] of Object.entries(lists)) expect(await shown(list, runId), name).toMatchObject({ failureReason: SECRET });

    await restrict();
    for (const [name, list] of Object.entries(lists)) {
      expect(await shown(list, runId), name).toMatchObject({ leaseId: "lease-1", failureReason: null });
      expect(await shown(list, siblingRunId), name).toMatchObject({ failureReason: SECRET });
    }
    await request(admin()).post(`${path()}/lift`).send({ reason: "Checked" });
    for (const [name, list] of Object.entries(lists)) expect(await shown(list, runId), name).toMatchObject({ failureReason: SECRET });
  });

  it("keeps the run's error out of the recovery of its task, and leaves the stored evidence to recovery itself", async () => {
    await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "workspace_validation",
      ownerType: "agent", ownerAgentId: agentId, cause: "workspace_validation_failed", fingerprint: `restore:${runId}`,
      nextAction: "Restore the workspace", evidence: { runId, restoreFailure: SECRET, workspaceId: "workspace-1" } });
    const pages: Array<[string, () => ReturnType<typeof admin>]> = [
      [`/api/issues/${issueId}/recovery-actions`, admin], [`/api/issues/${issueId}`, admin],
      [`/api/companies/${companyId}/issues`, admin], ["/api/agents/me/inbox-lite", role],
    ];
    for (const [page, app] of pages) expect((await request(app()).get(page)).text, page).toContain(SECRET);

    await restrict();
    for (const [page, app] of pages) {
      const res = await request(app()).get(page);
      expect(res.status, page).toBe(200);
      expect(res.text, page).toContain("workspace-1");
      expect(res.text, page).not.toContain(SECRET);
    }
    expect((await issueRecoveryActionService(db).getActiveForIssue(companyId, issueId))?.evidence).toMatchObject({ restoreFailure: SECRET });
    await request(admin()).post(`${path()}/lift`).send({ reason: "Checked" });
    expect((await request(admin()).get(pages[0]![0])).text).toContain(SECRET);
  });

  it("keeps the run's error out of the skill test it was made for", async () => {
    const [skill] = await db.insert(companySkills).values({ companyId, key: "company/demo", slug: "demo", name: "Demo",
      markdown: "# Demo" }).returning();
    const [version] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skill!.id, revisionNumber: 1 }).returning();
    const [testRun] = await db.insert(companySkillTestRuns).values({ companyId, skillId: skill!.id, skillVersionId: version!.id,
      agentId, issueId, inputSnapshot: "Try it", status: "failed", error: SECRET }).returning();
    const skills = companySkillService(db);
    const errors = async () => [(await skills.listTestRuns(companyId, skill!.id))[0]?.error,
      (await skills.getTestRunDetail(companyId, skill!.id, testRun!.id))?.error];
    expect(await errors()).toEqual([SECRET, SECRET]);
    await restrict();
    expect(await errors()).toEqual([null, null]);
    await request(admin()).post(`${path()}/lift`).send({ reason: "Checked" });
    expect(await errors()).toEqual([SECRET, SECRET]);
  });

  it("waits for a task being changed without holding its run, so the two never block each other", async () => {
    let answer!: Promise<{ status: number }>;
    await db.transaction(async (tx) => {
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("update");
      answer = Promise.resolve(restrict(admin(), runId, { reason: "Private", sourceIssueId: issueId }));
      await expect.poll(async () => (await db.execute(sql`select 1 from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`)).length).toBeGreaterThan(0);
      await tx.execute(sql`set local lock_timeout = '2s'`);
      await tx.update(heartbeatRuns).set({ nextAction: "changed with its task" }).where(eq(heartbeatRuns.id, runId));
    });
    expect((await answer).status).toBeLessThan(300);
    expect((await storedRun(runId))?.nextAction).toBe("changed with its task");
  });
});
