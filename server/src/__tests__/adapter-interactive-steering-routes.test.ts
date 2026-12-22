import { randomUUID } from "node:crypto";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { agents, heartbeatRunEvents, heartbeatRuns, issueComments } from "@paperclipai/db";
import type { AdapterExecutionContext, AdapterInteractiveControl } from "@paperclipai/adapter-utils";
import { withAdapterInteractiveControl } from "../services/adapter-interactive-control.js";
import { appendHeartbeatRunEvent } from "../services/heartbeat-run-events.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { createIssueQueuedCommentsHarness, type QueuedCommentsDb } from "./helpers/issue-queued-comments-harness.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const defer = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

// Real issue routes and PostgreSQL; only the provider behind the host-owned
// interactive control is a fixture.
describeEmbeddedPostgres("host-owned interactive adapter steering routes", () => {
  const h = createIssueQueuedCommentsHarness("paperclip-adapter-steering-");
  let db!: QueuedCommentsDb;
  beforeAll(() => { db = h.db; });

  async function seedInteractiveRun() {
    const seeded = await h.seedQueue();
    await db.update(agents).set({ adapterType: "codex_local" }).where(eq(agents.id, seeded.agentId));
    await db.update(heartbeatRuns).set({
      runtimeMode: "legacy", runtimeModeResolvedAt: new Date(),
      runnerProfileJson: { adapterInteractiveProtocol: "adapter_interactive_v1" },
    }).where(eq(heartbeatRuns.id, seeded.runId));
    await initializeRunIdentity(db, {
      companyId: seeded.companyId, runId: seeded.runId, issueId: seeded.issueId,
      responsibleUserId: "queue-owner", cause: "company_default",
    });
    const client = h.app(seeded.companyId);
    const queue = () => request(client).get(`/api/issues/${seeded.issueId}/queued-comments`);
    const steer = (body: Record<string, unknown>, commentId = seeded.commentIds[0]!) =>
      request(client).post(`/api/issues/${seeded.issueId}/queued-comments/${commentId}/steer`).send(body);
    const persist = async (receipt: { turnId: string; correlationId: string; phase: "attempt" | "acknowledged"; sourceInstanceId: string; sourceSeq: number }) => {
      const payload = { protocol: "adapter_interactive_v1", turnId: receipt.turnId, correlationId: receipt.correlationId };
      const saved = await appendHeartbeatRunEvent(db, {
        companyId: seeded.companyId, runId: seeded.runId, agentId: seeded.agentId,
        eventType: receipt.phase === "attempt" ? "adapter.steering.attempted" : "adapter.steering.acknowledged",
        payload,
        nativeSource: {
          sourceInstanceId: receipt.sourceInstanceId,
          sourceEventId: `${receipt.phase === "attempt" ? "adapter-steer-attempt" : "adapter-steer"}:${receipt.correlationId}`,
          sourceSeq: receipt.sourceSeq, protocolSchemaVersion: 1, canonicalPayload: payload,
        },
      });
      if (receipt.phase === "attempt" && saved.disposition === "duplicate") throw new Error("Already attempted");
    };
    const adapterEvents = async () => (await db.select().from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, seeded.runId))).filter((event) => event.eventType.startsWith("adapter.steering."));
    async function withOwner<T>(control: Omit<AdapterInteractiveControl, "protocol">, callback: () => Promise<T>) {
      const end = defer(), ready = defer();
      const context = { runId: seeded.runId, agent: { id: seeded.agentId, companyId: seeded.companyId },
        config: { experimentalLiveSteering: true } } as unknown as AdapterExecutionContext;
      const lifetime = withAdapterInteractiveControl(context, async (execution) => {
        execution.registerInteractiveControl!({ protocol: "adapter_interactive_v1", ...control });
        ready.resolve();
        await end.promise;
      }, persist);
      try {
        await ready.promise;
        return await callback();
      } finally {
        end.resolve();
        await lifetime;
      }
    }
    return { seeded, client, queue, steer, adapterEvents, withOwner };
  }

  it("commits queue delivery only after the host-owned durable acknowledgement", async () => {
    const f = await seedInteractiveRun();
    let calls = 0;
    await f.withOwner({
      snapshot: () => ({ activeTurnId: "turn-local", steering: true }),
      steer: async (input) => { calls++; return { turnId: input.expectedTurnId, correlationId: input.correlationId }; },
    }, async () => {
      const queue = await f.queue();
      expect(queue.status, JSON.stringify(queue.body)).toBe(200);
      expect(queue.body).toMatchObject({ protocol: "adapter_interactive_v1", steeringDisposition: "available" });
      const body = { queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId };
      const response = await f.steer(body);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.entries.map((entry: { comment: { id: string } }) => entry.comment.id)).toEqual([f.seeded.commentIds[1]]);
      expect((await f.steer(body)).status).toBe(200);
      expect(calls).toBe(1);
      expect((await f.adapterEvents()).filter((event) => event.eventType === "adapter.steering.acknowledged")).toHaveLength(1);
    });
  });

  it("serializes concurrent duplicate deliveries and refuses stale revisions", async () => {
    const f = await seedInteractiveRun();
    const ack = defer(), called = defer();
    let calls = 0;
    try {
      await f.withOwner({
        snapshot: () => ({ activeTurnId: "concurrent-turn", steering: true }),
        steer: async (input) => { calls++; called.resolve(); await ack.promise; return { turnId: input.expectedTurnId, correlationId: input.correlationId }; },
      }, async () => {
        const queue = await f.queue();
        const body = { queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId };
        expect((await f.steer({ ...body, revision: "unrelated-stale-revision" })).status).toBe(409);
        expect(calls).toBe(0);
        const first = f.steer(body).then((response) => response);
        await called.promise;
        const second = f.steer(body).then((response) => response);
        ack.resolve();
        const responses = await Promise.all([first, second]);
        expect(responses.every((response) => response.status === 200), JSON.stringify(responses.map((response) => response.body))).toBe(true);
        expect(calls).toBe(1);
        const events = await f.adapterEvents();
        expect(events.filter((event) => event.eventType === "adapter.steering.attempted")).toHaveLength(1);
        expect(events.filter((event) => event.eventType === "adapter.steering.acknowledged")).toHaveLength(1);
      });
    } finally {
      ack.resolve();
    }
  });

  it("keeps the message after an uncertain failed attempt and refuses replay after owner replacement", async () => {
    const f = await seedInteractiveRun();
    let calls = 0;
    const failing = {
      snapshot: () => ({ activeTurnId: "failed-turn", steering: true }),
      steer: async (): Promise<never> => { calls++; throw new Error("Synthetic SSH loss after uncertain delivery"); },
    };
    let body!: Record<string, unknown>;
    await f.withOwner(failing, async () => {
      const queue = await f.queue();
      body = { queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId };
      expect((await f.steer(body)).status).toBe(409);
      expect((await f.queue()).body.entries).toHaveLength(2);
    });
    await f.withOwner(failing, async () => {
      expect((await f.steer(body)).status).toBe(409);
    });
    expect(calls).toBe(1);
    const queue = await f.queue();
    expect(queue.body).toMatchObject({ protocol: "adapter_interactive_v1", steeringDisposition: "temporarily_unavailable" });
    expect(queue.body.entries).toHaveLength(2);
    expect((await f.adapterEvents()).filter((event) => event.eventType === "adapter.steering.acknowledged")).toHaveLength(0);
  });

  it("keeps a durable acknowledgement across a queue transaction rollback without provider redelivery", async () => {
    const f = await seedInteractiveRun();
    let calls = 0;
    await f.withOwner({
      snapshot: () => ({ activeTurnId: "ack-turn", steering: true }),
      steer: async (input) => { calls++; return { turnId: input.expectedTurnId, correlationId: input.correlationId }; },
    }, async () => {
      const queue = await f.queue();
      const body = { queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId };
      // A local fault fixture: fail only the wake consumption update.
      await db.execute(sql.raw(`CREATE FUNCTION adapter_steer_fail_queue() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic queue commit failure'; END $$`));
      await db.execute(sql.raw(`CREATE TRIGGER adapter_steer_fail_queue BEFORE UPDATE ON agent_wakeup_requests FOR EACH ROW EXECUTE FUNCTION adapter_steer_fail_queue()`));
      try {
        expect((await f.steer(body)).status).toBe(500);
        expect(calls).toBe(1);
      } finally {
        await db.execute(sql.raw("DROP TRIGGER adapter_steer_fail_queue ON agent_wakeup_requests"));
        await db.execute(sql.raw("DROP FUNCTION adapter_steer_fail_queue()"));
      }
      expect((await f.queue()).body.entries).toHaveLength(2);
      const recovered = await f.steer(body);
      expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);
      expect(recovered.body.entries).toHaveLength(1);
      expect(calls).toBe(1);
    });
  });

  it("leaves a run without the opt-in on the legacy protocol, which refuses steering", async () => {
    const f = await seedInteractiveRun();
    await db.update(heartbeatRuns).set({ runnerProfileJson: {} }).where(eq(heartbeatRuns.id, f.seeded.runId));
    const queue = await f.queue();
    expect(queue.body.protocol).toBe("legacy");
    const response = await f.steer({ queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId });
    expect(response.status).toBe(409);
    expect(response.body.details.code).toBe("steering_unsupported");
    expect(await f.adapterEvents()).toHaveLength(0);
  });

  it("keeps an opted-in run without a live owner interactive but unavailable, never legacy", async () => {
    const f = await seedInteractiveRun();
    const queue = await f.queue();
    expect(queue.body).toMatchObject({ protocol: "adapter_interactive_v1", steeringDisposition: "temporarily_unavailable" });
    const response = await f.steer({ queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId });
    expect(response.status).toBe(409);
    expect((await f.queue()).body.entries).toHaveLength(2);
    expect(await f.adapterEvents()).toHaveLength(0);
  });

  it("treats a mismatched acknowledgement as uncertain and keeps the message queued", async () => {
    const f = await seedInteractiveRun();
    await f.withOwner({
      snapshot: () => ({ activeTurnId: "mismatch-turn", steering: true }),
      steer: async () => ({ turnId: "wrong-turn", correlationId: "wrong-id" }),
    }, async () => {
      const queue = await f.queue();
      const response = await f.steer({ queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId });
      expect(response.status).toBe(409);
      expect(response.body.details.retryable).toBe(true);
      expect((await f.queue()).body.entries).toHaveLength(2);
      const events = await f.adapterEvents();
      expect(events.filter((event) => event.eventType === "adapter.steering.attempted")).toHaveLength(1);
      expect(events.filter((event) => event.eventType === "adapter.steering.acknowledged")).toHaveLength(0);
    });
  });

  it("refuses an unrelated company before any provider access", async () => {
    const f = await seedInteractiveRun();
    let calls = 0;
    await f.withOwner({
      snapshot: () => ({ activeTurnId: "guarded-turn", steering: true }),
      steer: async (): Promise<never> => { calls++; throw new Error("Must never reach provider"); },
    }, async () => {
      const queue = await f.queue();
      const body = { queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId };
      const outsider = h.app(randomUUID(), "unrelated-user");
      const response = await request(outsider)
        .post(`/api/issues/${f.seeded.issueId}/queued-comments/${f.seeded.commentIds[0]}/steer`).send(body);
      // Native access resolution conceals a different company's issue as 404.
      expect(response.status).toBe(404);
      expect(calls).toBe(0);
      expect(await f.adapterEvents()).toHaveLength(0);
    });
  });

  it("refuses an agent and a run that is not the queue's target before any provider access", async () => {
    const f = await seedInteractiveRun();
    let calls = 0;
    await f.withOwner({
      snapshot: () => ({ activeTurnId: "guarded-turn", steering: true }),
      steer: async (): Promise<never> => { calls++; throw new Error("Must never reach provider"); },
    }, async () => {
      const queue = await f.queue();
      const body = { queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId };
      const agent = h.app(f.seeded.companyId, "queue-owner", { agentId: f.seeded.agentId, runId: f.seeded.runId });
      const refused = await request(agent)
        .post(`/api/issues/${f.seeded.issueId}/queued-comments/${f.seeded.commentIds[0]}/steer`).send(body);
      expect(refused.status).toBe(403);
      const elsewhere = await f.steer({ ...body, targetRunId: randomUUID() });
      expect(elsewhere.status).toBe(409);
      expect(elsewhere.body.details.code).toBe("queued_comment_stale_target");
      expect(calls).toBe(0);
      expect(await f.adapterEvents()).toHaveLength(0);
      expect((await f.queue()).body.entries).toHaveLength(2);
    });
  });

  // The first queued message was written by another agent under a person's name:
  // the run identity accepts it, so only the audience checks can stop it.
  async function seedAgentMessage() {
    const f = await seedInteractiveRun();
    const senderId = randomUUID();
    await db.insert(agents).values({
      id: senderId, companyId: f.seeded.companyId, name: "Sender", role: "engineer", adapterType: "process",
    });
    await db.update(issueComments).set({ derivedAuthorAgentId: senderId })
      .where(eq(issueComments.id, f.seeded.commentIds[0]!));
    const setMayComment = (allowed: boolean) => db.update(agents)
      .set({ permissions: { interactions: { canCommentOnOtherTasks: allowed } } }).where(eq(agents.id, senderId));
    const entryIds = async () => ((await f.queue()).body.entries as { comment: { id: string } }[]).map((entry) => entry.comment.id);
    return { ...f, senderId, setMayComment, entryIds };
  }

  it("never steers a message from an agent that may no longer comment on other tasks", async () => {
    const f = await seedAgentMessage();
    let calls = 0;
    await f.withOwner({
      snapshot: () => ({ activeTurnId: "audience-turn", steering: true }),
      steer: async (): Promise<never> => { calls++; throw new Error("Must never reach provider"); },
    }, async () => {
      const queue = await f.queue();
      const body = { queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId };
      expect(await f.entryIds()).toEqual(f.seeded.commentIds);
      await f.setMayComment(false);
      const refused = await f.steer(body);
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body.details).toMatchObject({
        deliveryCode: "agent_interaction_delivery_denied", permission: "canCommentOnOtherTasks", actorAgentId: f.senderId,
      });
      // The refusal is final: the message leaves the queue, the other one stays.
      expect(await f.entryIds()).toEqual([f.seeded.commentIds[1]]);
      await f.setMayComment(true);
      expect((await f.steer(body)).status).toBe(403);
      expect(calls).toBe(0);
      expect(await f.adapterEvents()).toHaveLength(0);
    });
  });

  it("checks the sender again under the queue lock when the permission is withdrawn after the first check", async () => {
    const f = await seedAgentMessage();
    let calls = 0;
    await f.withOwner({
      snapshot: () => ({ activeTurnId: "audience-turn", steering: true }),
      steer: async (): Promise<never> => { calls++; throw new Error("Must never reach provider"); },
    }, async () => {
      const queue = await f.queue();
      const body = { queueId: queue.body.queueId, revision: queue.body.revision, targetRunId: queue.body.targetRunId };
      // A local fixture: the identity reservation sits between the two checks.
      await db.execute(sql.raw(`CREATE FUNCTION adapter_steer_withdraw() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        UPDATE agents SET permissions = '{"interactions":{"canCommentOnOtherTasks":false}}'::jsonb WHERE id = '${f.senderId}';
        RETURN NEW; END $$`));
      await db.execute(sql.raw(`CREATE TRIGGER adapter_steer_withdraw AFTER INSERT ON run_identity_contexts FOR EACH ROW EXECUTE FUNCTION adapter_steer_withdraw()`));
      try {
        const refused = await f.steer(body);
        expect(refused.status, JSON.stringify(refused.body)).toBe(403);
        expect(refused.body.details).toMatchObject({
          deliveryCode: "agent_interaction_delivery_denied", permission: "canCommentOnOtherTasks", actorAgentId: f.senderId,
        });
      } finally {
        await db.execute(sql.raw("DROP TRIGGER adapter_steer_withdraw ON run_identity_contexts"));
        await db.execute(sql.raw("DROP FUNCTION adapter_steer_withdraw()"));
      }
      expect(calls).toBe(0);
      expect(await f.adapterEvents()).toHaveLength(0);
      expect(await f.entryIds()).toEqual(f.seeded.commentIds);
    });
  });
});
