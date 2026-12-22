import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// STUDIO-0073: a person's message on a task whose run was cut starts one run. When the task waits on a scheduled
// retry, the message cancels that retry; the cancellation used to file an automatic continuation as well, which
// already read the message in the thread, and the message then got a second run of its own.
const support = await getEmbeddedPostgresTestSupport();
const ADAPTER = "codex_local";

(support.supported ? describe : describe.skip)("a person's message on a task that waits on a scheduled retry", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-retry-comment-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    await db.insert(authUsers).values({ id: "board-user", name: "Board", email: "board@example.test", emailVerified: true,
      createdAt: new Date(), updatedAt: new Date() });
    registerServerAdapter({
      type: ADAPTER, supportsLocalAgentJwt: false,
      // The role ends its task, so nothing asks it to go on.
      execute: async (input) => {
        const issueId = String((input.context as { issueId?: string }).issueId);
        await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, issueId));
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

  it.each(["post", "patch"] as const)("starts one run, for the message (%s)", async (method) => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), cutRunId = randomUUID(), retryRunId = randomUUID();
    const prefix = `R${companyId.replaceAll("-", "").slice(0, 5).toUpperCase()}`;
    const cutAt = new Date(Date.now() - 60_000);
    await db.insert(companies).values({ id: companyId, name: "Retry comment", issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "board-user" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "operator" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Dev", role: "engineer", status: "idle", adapterType: ADAPTER,
      adapterConfig: {}, permissions: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Cut task", status: "in_progress", assigneeAgentId: agentId,
      issueNumber: 1, identifier: `${prefix}-1`, responsibleUserId: "board-user" });
    const context = { issueId, taskId: issueId };
    await db.insert(heartbeatRuns).values({ id: cutRunId, companyId, agentId, issueId, runtimeMode: "legacy", status: "cancelled",
      errorCode: "agent_paused", invocationSource: "assignment", responsibleUserId: "board-user",
      startedAt: new Date(cutAt.getTime() - 60_000), finishedAt: cutAt, contextSnapshot: { ...context, wakeReason: "issue_assigned" } });
    await db.insert(heartbeatRuns).values({ id: retryRunId, companyId, agentId, issueId, runtimeMode: "legacy", status: "scheduled_retry",
      invocationSource: "automation", retryOfRunId: cutRunId, responsibleUserId: "board-user",
      scheduledRetryAt: new Date(Date.now() + 30 * 60_000), scheduledRetryAttempt: 1, scheduledRetryReason: "transient_failure",
      contextSnapshot: { ...context, wakeReason: "transient_failure_retry" } });
    await db.update(issues).set({ executionRunId: retryRunId, executionLockedAt: new Date() }).where(eq(issues.id, issueId));

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "board", source: "session", userId: "board-user", companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "operator" }], isInstanceAdmin: false };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    if (method === "post") {
      await request(app).post(`/api/issues/${issueId}/comments`).send({ body: "Please continue with this detail." }).expect(201);
    } else {
      await request(app).patch(`/api/issues/${issueId}`).send({ comment: "Please continue with this detail." }).expect(200);
    }

    const read = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, issueId));
    // The route wakes the assignee after its answer: wait for the message's own run, then for the role to be at rest.
    await expect.poll(async () => (await read()).some(run => run.contextSnapshot?.wakeReason === "issue_commented" &&
      run.status === "succeeded"), { timeout: 30_000 }).toBe(true);
    await heartbeat.drainActiveRunExecutions();
    const runs = await read();
    expect(runs.find(run => run.id === retryRunId)).toMatchObject({ status: "cancelled", errorCode: "scheduled_retry_superseded" });
    expect(runs.filter(run => run.startedAt && run.id !== cutRunId).map(run => run.contextSnapshot?.wakeReason)).toEqual(["issue_commented"]);
  }, 60_000);
});
