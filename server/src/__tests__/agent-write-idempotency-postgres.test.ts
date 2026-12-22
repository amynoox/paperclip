import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { IDEMPOTENT_REPLAY_HEADER, issueRoutes } from "../routes/issues.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres agent write idempotency tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

/**
 * A write can commit while its bridge response is lost; the agent then re-sends
 * it. These tests prove, against the real routes and a real database, that a
 * re-sent agent comment or card answer returns the stored result once, with no
 * second row, activity entry or wake.
 */
describeEmbeddedPostgres("agent write idempotency (routes + postgres)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-write-idempotency-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    const cleanups = [
      () => db.delete(issueThreadInteractions),
      () => db.delete(issueComments),
      () => db.delete(activityLog),
      () => db.delete(agentWakeupRequests),
      () => db.delete(heartbeatRuns),
      () => db.delete(agentWakeupRequests),
      () => db.delete(heartbeatRuns),
      () => db.delete(issues),
      () => db.delete(agents),
      () => db.delete(companies),
    ];
    for (const cleanup of cleanups) await cleanup().catch(() => undefined);
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  });

  function app(actor: Record<string, unknown>) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    testApp.use("/api", issueRoutes(db, {} as any, {}));
    testApp.use(errorHandler);
    return testApp;
  }

  let sequence = 0;

  async function seed() {
    sequence += 1;
    const prefix = `IDM${sequence}`;
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `${prefix} Company`,
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    const [writer, assignee] = await db.insert(agents).values(["Writer", "Assignee"].map((name) => ({
      companyId,
      name: `${prefix} ${name}`,
      role: "engineer",
      status: "idle" as const,
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    }))).returning();
    const [ownIssue, assigneeIssue] = await db.insert(issues).values([
      {
        companyId,
        identifier: `${prefix}-1`,
        title: "Writer task",
        status: "in_progress" as const,
        priority: "medium" as const,
        assigneeAgentId: writer.id,
        responsibleUserId: "responsible-user",
      },
      {
        companyId,
        identifier: `${prefix}-2`,
        title: "Assignee task",
        status: "todo" as const,
        priority: "medium" as const,
        assigneeAgentId: assignee.id,
        responsibleUserId: "responsible-user",
      },
    ]).returning();
    const [writerRun, assigneeRun] = await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId: writer.id,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "running",
        contextSnapshot: { issueId: ownIssue.id, wakeReason: "issue_assigned" },
      },
      {
        companyId,
        agentId: assignee.id,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "running",
        contextSnapshot: { issueId: assigneeIssue.id, wakeReason: "issue_assigned" },
      },
    ]).returning();
    return { companyId, writer, assignee, ownIssue, assigneeIssue, writerRun, assigneeRun };
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;

  const writerApp = (f: Fixture) =>
    app({ type: "agent", source: "agent_key", companyId: f.companyId, agentId: f.writer.id, runId: f.writerRun.id });
  const assigneeApp = (f: Fixture) =>
    app({ type: "agent", source: "agent_key", companyId: f.companyId, agentId: f.assignee.id, runId: f.assigneeRun.id });

  // Comment wakes are queued after the response; give them time to land before counting.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 750));

  async function counts(f: Fixture, issueId: string) {
    const [comments, activity, wakes] = await Promise.all([
      db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.issueId, issueId)),
      db.select({ id: activityLog.id }).from(activityLog).where(eq(activityLog.companyId, f.companyId)),
      db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, f.companyId)),
    ]);
    return { comments: comments.length, activity: activity.length, wakes: wakes.length };
  }

  it("replays a re-sent agent comment once, with the replay header and no second effect", async () => {
    const f = await seed();
    const clientRequestId = randomUUID();
    const body = { body: "Progress note for the assignee", clientRequestId };

    const first = await request(writerApp(f)).post(`/api/issues/${f.assigneeIssue.id}/comments`).send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.headers[IDEMPOTENT_REPLAY_HEADER]).toBeUndefined();
    expect(first.body).toMatchObject({ authorAgentId: f.writer.id, clientRequestId, body: body.body });
    await settle();
    const afterFirst = await counts(f, f.assigneeIssue.id);
    expect(afterFirst.wakes).toBeGreaterThan(0);
    expect(afterFirst.comments).toBe(1);
    expect(afterFirst.activity).toBeGreaterThan(0);

    const second = await request(writerApp(f)).post(`/api/issues/${f.assigneeIssue.id}/comments`).send(body);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
    expect(second.body).toMatchObject({ id: first.body.id, authorAgentId: f.writer.id, body: body.body });
    await settle();
    expect(await counts(f, f.assigneeIssue.id)).toEqual(afterFirst);
  }, 30_000);

  it("refuses the same clientRequestId with a different body", async () => {
    const f = await seed();
    const clientRequestId = randomUUID();
    const first = await request(writerApp(f)).post(`/api/issues/${f.ownIssue.id}/comments`)
      .send({ body: "First body", clientRequestId });
    expect(first.status, JSON.stringify(first.body)).toBe(201);

    const reused = await request(writerApp(f)).post(`/api/issues/${f.ownIssue.id}/comments`)
      .send({ body: "Another body", clientRequestId });
    expect(reused.status, JSON.stringify(reused.body)).toBe(409);
    expect(reused.body.code).toBe("client_request_id_reused");
    expect(reused.headers[IDEMPOTENT_REPLAY_HEADER]).toBeUndefined();
    expect((await counts(f, f.ownIssue.id)).comments).toBe(1);
  }, 30_000);

  it("replays a re-sent agent PATCH comment without a second comment", async () => {
    const f = await seed();
    const commentClientRequestId = randomUUID();
    const body = { comment: "Status note with the patch", commentClientRequestId };

    const first = await request(writerApp(f)).patch(`/api/issues/${f.ownIssue.id}`).send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.headers[IDEMPOTENT_REPLAY_HEADER]).toBeUndefined();
    await settle();
    const afterFirst = await counts(f, f.ownIssue.id);
    expect(afterFirst.comments).toBe(1);

    const second = await request(writerApp(f)).patch(`/api/issues/${f.ownIssue.id}`).send(body);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
    expect(second.body.comment).toMatchObject({ id: first.body.comment.id, body: body.comment });
    await settle();
    expect(await counts(f, f.ownIssue.id)).toEqual(afterFirst);

    const reused = await request(writerApp(f)).patch(`/api/issues/${f.ownIssue.id}`)
      .send({ comment: "A different note", commentClientRequestId });
    expect(reused.status, JSON.stringify(reused.body)).toBe(409);
    expect(reused.body.code).toBe("client_request_id_reused");
  }, 30_000);

  // The stored text of an agent comment has its made-up-host links made
  // relative; a re-sent body with the same link is still the same write.
  it("replays a re-sent agent comment whose link the server made relative", async () => {
    const f = await seed();
    const clientRequestId = randomUUID();
    const prefix = f.assigneeIssue.identifier!.split("-")[0];
    const body = { body: `See https://paperclip.local/${prefix}/issues/${f.assigneeIssue.identifier}`, clientRequestId };

    const first = await request(writerApp(f)).post(`/api/issues/${f.assigneeIssue.id}/comments`).send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.body).not.toBe(body.body);
    await settle();
    const afterFirst = await counts(f, f.assigneeIssue.id);

    const second = await request(writerApp(f)).post(`/api/issues/${f.assigneeIssue.id}/comments`).send(body);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
    expect(second.body).toMatchObject({ id: first.body.id, body: first.body.body });
    await settle();
    expect(await counts(f, f.assigneeIssue.id)).toEqual(afterFirst);
  }, 30_000);

  it("answers a re-sent agent PATCH in the shape of the first answer, without the claim token hash", async () => {
    const f = await seed();
    await db.update(issues).set({ claimTokenHash: "stored-claim-token-hash" }).where(eq(issues.id, f.ownIssue.id));
    const body = { comment: "Status note with the patch", commentClientRequestId: randomUUID() };

    const first = await request(writerApp(f)).patch(`/api/issues/${f.ownIssue.id}`).send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).not.toHaveProperty("claimTokenHash");

    const second = await request(writerApp(f)).patch(`/api/issues/${f.ownIssue.id}`).send(body);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
    expect(second.body).not.toHaveProperty("claimTokenHash");
    expect(second.body).toHaveProperty("channelPath", first.body.channelPath);
    expect(second.body).toMatchObject({ id: f.ownIssue.id, changes: {} });
  }, 30_000);

  // The PATCH that hands the task over takes its author's right to change it: the re-send is answered before any
  // check that the first write itself made fail.
  it("replays a re-sent agent PATCH that handed the task to another agent, with no second effect", async () => {
    const f = await seed();
    // The new assignee's own run may write activity at any moment: only what the author's writes caused is counted.
    const caused = async () => ({
      comments: (await counts(f, f.ownIssue.id)).comments,
      activity: (await db.select({ action: activityLog.action }).from(activityLog)
        .where(eq(activityLog.actorId, f.writer.id))).map(row => row.action).sort(),
      wakes: (await db.select({ agentId: agentWakeupRequests.agentId }).from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.requestedByActorId, f.writer.id))).map(row => row.agentId),
    });
    const body = { status: "todo", assigneeAgentId: f.assignee.id, comment: "Your turn", commentClientRequestId: randomUUID() };

    const first = await request(writerApp(f)).patch(`/api/issues/${f.ownIssue.id}`).send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.headers[IDEMPOTENT_REPLAY_HEADER]).toBeUndefined();
    expect(first.body).toMatchObject({ assigneeAgentId: f.assignee.id });
    await settle();
    const afterFirst = await caused();
    expect(afterFirst).toEqual({ comments: 1, activity: ["issue.comment_added", "issue.updated"], wakes: [f.assignee.id] });

    const second = await request(writerApp(f)).patch(`/api/issues/${f.ownIssue.id}`).send(body);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
    expect(second.body).toMatchObject({ id: f.ownIssue.id, assigneeAgentId: f.assignee.id, changes: {} });
    expect(second.body.comment).toMatchObject({ id: first.body.comment.id });
    await settle();
    expect(await caused()).toEqual(afterFirst);
  }, 30_000);

  it("reads back the caller's own comment by clientRequestId only", async () => {
    const f = await seed();
    const clientRequestId = randomUUID();
    const created = await request(writerApp(f)).post(`/api/issues/${f.assigneeIssue.id}/comments`)
      .send({ body: "Recorded note", clientRequestId });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const recorded = await request(writerApp(f))
      .get(`/api/issues/${f.assigneeIssue.id}/comments/by-client-request/${clientRequestId}`);
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(200);
    expect(recorded.body).toMatchObject({
      outcome: "recorded",
      comment: { id: created.body.id, body: "Recorded note", authorAgentId: f.writer.id },
    });

    const missing = await request(writerApp(f))
      .get(`/api/issues/${f.assigneeIssue.id}/comments/by-client-request/${randomUUID()}`);
    expect(missing.status, JSON.stringify(missing.body)).toBe(404);
    expect(missing.body).toEqual({ outcome: "not_recorded" });

    const otherAgent = await request(assigneeApp(f))
      .get(`/api/issues/${f.assigneeIssue.id}/comments/by-client-request/${clientRequestId}`);
    expect(otherAgent.status, JSON.stringify(otherAgent.body)).toBe(404);
    expect(otherAgent.body).toEqual({ outcome: "not_recorded" });
  }, 30_000);

  async function seedInteraction(f: Fixture, kind: "ask_user_questions" | "request_confirmation") {
    const payload = kind === "ask_user_questions"
      ? {
        version: 1,
        questions: [{
          id: "scope",
          prompt: "Which scope?",
          selectionMode: "single",
          options: [{ id: "phase-1", label: "Phase 1" }, { id: "phase-2", label: "Phase 2" }],
        }],
      }
      : { version: 1, prompt: "Proceed?" };
    const [row] = await db.insert(issueThreadInteractions).values({
      companyId: f.companyId,
      issueId: f.ownIssue.id,
      kind,
      status: "pending",
      continuationPolicy: "wake_assignee",
      requestedResolverPolicy: "anyone",
      effectiveResolverPolicy: "anyone",
      payload: payload as never,
    }).returning({ id: issueThreadInteractions.id });
    return row.id;
  }

  it("replays a card answered twice by the same agent with the same answer, refuses a different one", async () => {
    const f = await seed();
    const interactionId = await seedInteraction(f, "ask_user_questions");
    const path = `/api/issues/${f.ownIssue.id}/interactions/${interactionId}/respond`;
    const answer = { answers: [{ questionId: "scope", optionIds: ["phase-1"] }] };

    const first = await request(writerApp(f)).post(path).send(answer);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.headers[IDEMPOTENT_REPLAY_HEADER]).toBeUndefined();
    await settle();
    const afterFirst = await counts(f, f.ownIssue.id);

    const second = await request(writerApp(f)).post(path).send(answer);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
    expect(second.body).toMatchObject({ id: interactionId, status: "answered" });
    await settle();
    expect(await counts(f, f.ownIssue.id)).toEqual(afterFirst);

    const different = await request(writerApp(f)).post(path)
      .send({ answers: [{ questionId: "scope", optionIds: ["phase-2"] }] });
    expect(different.status, JSON.stringify(different.body)).toBe(409);
    expect(different.headers[IDEMPOTENT_REPLAY_HEADER]).toBeUndefined();

    const otherActor = await request(assigneeApp(f)).post(path).send(answer);
    expect(otherActor.status, JSON.stringify(otherActor.body)).not.toBe(200);
    expect(otherActor.headers[IDEMPOTENT_REPLAY_HEADER]).toBeUndefined();

    const [stored] = await db.select({ result: issueThreadInteractions.result })
      .from(issueThreadInteractions).where(and(
        eq(issueThreadInteractions.id, interactionId), eq(issueThreadInteractions.companyId, f.companyId),
      ));
    expect(JSON.stringify(stored.result)).toContain("phase-1");
    expect(JSON.stringify(stored.result)).not.toContain("phase-2");
  }, 30_000);

  it("replays a confirmation rejected twice with the same reason, refuses a different reason", async () => {
    const f = await seed();
    const interactionId = await seedInteraction(f, "request_confirmation");
    const path = `/api/issues/${f.ownIssue.id}/interactions/${interactionId}/reject`;

    const first = await request(writerApp(f)).post(path).send({ reason: "Not now" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await settle();
    const afterFirst = await counts(f, f.ownIssue.id);

    const second = await request(writerApp(f)).post(path).send({ reason: "Not now" });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
    expect(second.body).toMatchObject({ id: interactionId, status: "rejected" });
    await settle();
    expect(await counts(f, f.ownIssue.id)).toEqual(afterFirst);

    const different = await request(writerApp(f)).post(path).send({ reason: "Another reason" });
    expect(different.status, JSON.stringify(different.body)).toBe(409);
  }, 30_000);
});
