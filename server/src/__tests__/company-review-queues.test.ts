import { randomUUID } from "node:crypto";
import { setImmediate as immediate } from "node:timers/promises";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments,
  issueRelations, issueThreadInteractions, issues, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { agentService } from "../services/agents.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES, type DeliveryQueue } from "../services/delivery-work-notifications.js";
import { heartbeatService } from "../services/heartbeat.js";
import { HELD_DEPENDENCY_TRACE_KEY } from "../services/heartbeat/held-dependency-comments.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { issueService } from "../services/issues.js";
import { listBlockedTasksToReview, reviewBlockedTasks } from "../services/recovery/blocked-task-review.js";
import { HELD_HANDOVER_BACKSTOP_ATTEMPT_REASON, HELD_HANDOVER_BACKSTOP_FIRST_WAIT_MS, reconcileHeldCommentHandover,
} from "../services/recovery/held-comment-handover-backstop.js";
import { reviewOwnerAttention } from "../services/recovery/owner-attention.js";
import { recoveryService } from "../services/recovery/service.js";
import { relaunchUnansweredAgentQuestions, UNANSWERED_QUESTION_RELAUNCH_REASON, unansweredQuestionManagerKey,
} from "../services/recovery/unanswered-agent-question.js";
import { registerIssueRecoveryWork } from "../services/recovery/work.js";

vi.setConfig({ testTimeout: 120_000 });

// Our company reviews run from the recovery work registration, on the notices the product itself writes. Every test
// here goes through that registration (load, then check): a review called directly would not show that nothing calls it.
vi.mock("../services/recovery/owner-attention.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/recovery/owner-attention.js")>();
  return { ...actual, reviewOwnerAttention: vi.fn(actual.reviewOwnerAttention) };
});

describe("the company reviews of the recovery work", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let coordinator: ReturnType<typeof createDeliveryWorkCoordinator>;
  const errors: unknown[] = [];
  const passes = new Set<Promise<unknown>>();
  const deadlines = new Map<DeliveryQueue, () => number | null>();
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("company-review-queues-");
    db = createDb(database.connectionString, { maxConnections: 10, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    // The driver opens a connection on a timer: fill the pool on the real clock, before the tests fake it.
    await Promise.all(Array.from({ length: 10 }, () => db.execute(sql`select pg_sleep(0.1)`)));
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  beforeEach(async () => {
    // The first pass of every queue takes all the companies: none may be left from the test before.
    await db.execute(sql`truncate companies cascade`);
    await db.execute(sql`alter table issue_thread_interactions alter column created_at set default now()`);
    errors.length = 0; deadlines.clear();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true,
      onError: error => errors.push(error) });
    const register = coordinator.register.bind(coordinator);
    coordinator.register = (queue, task) => {
      deadlines.set(queue, () => task.nextRunAt?.() ?? null);
      return register(queue, { ...task, run: signal => {
        const pass = Promise.resolve(task.run(signal)); passes.add(pass);
        void pass.then(() => passes.delete(pass), () => passes.delete(pass));
        return pass;
      } });
    };
  });
  afterEach(async () => {
    await coordinator.stop();
    vi.useRealTimers(); vi.restoreAllMocks();
    expect(errors).toEqual([]);
  });
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  type Owner = Parameters<typeof registerIssueRecoveryWork>[2];
  /** The recovery work, with only the reviews under test doing anything. */
  async function start(owner: Partial<Owner>) {
    await registerIssueRecoveryWork(db, coordinator, { stranded: async () => {}, orphanBlockers: async () => {},
      recoveryActions: async () => {}, dependencies: async () => ({ enqueueFailed: 0 }), locks: async () => {},
      watchdogs: async () => ({ incomplete: 0 }), schedulingSuppressed: async () => false, ...owner }, () => true).ready;
    await advance(1_500);
  }
  async function advance(ms: number) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      await vi.advanceTimersByTimeAsync(Math.min(500, until - Date.now()));
      await Promise.allSettled([...passes]); await immediate();
    }
  }
  const deadlineOf = (queue: DeliveryQueue) => deadlines.get(queue)!();

  async function seed() {
    const companyId = randomUUID(), ceo = randomUUID(), manager = randomUUID(), dev = randomUUID();
    const owner = `owner-${companyId}`, prefix = `C${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(authUsers).values({ id: owner, name: "Owner", email: `${owner}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Studio", issuePrefix: prefix, defaultResponsibleUserId: owner,
      requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalId: owner, principalType: "user", status: "active", membershipRole: "owner" });
    const role = { companyId, adapterType: "process", status: "idle", permissions: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true } } };
    await db.insert(agents).values([
      { ...role, id: ceo, name: "CEO", role: "ceo" },
      { ...role, id: manager, name: "CTO", role: "cto", reportsTo: ceo },
      { ...role, id: dev, name: "Dev Unity", role: "engineer", reportsTo: manager },
    ]);
    let count = 0;
    const issue = async (input: Partial<typeof issues.$inferInsert>) => {
      count += 1;
      const [row] = await db.insert(issues).values({ companyId, identifier: `${prefix}-${count}`, issueNumber: count,
        title: `Task ${count}`, status: "in_progress", createdAt: new Date(), ...input }).returning();
      return row!;
    };
    const blocks = async (blockerId: string, blockedId: string) => (await db.insert(issueRelations).values({ companyId, issueId: blockerId,
      relatedIssueId: blockedId, type: "blocks", createdAt: new Date() }).returning())[0]!;
    return { companyId, ceo, manager, dev, owner, issue, blocks };
  }

  describe("what waits on the owner (STUDIO-0128)", () => {
    const ownerReview = () => {
      const wake = vi.fn().mockResolvedValue({ id: randomUUID(), wakeupRequestId: randomUUID() });
      return { wake, ownerAttention: async (scope: { companyId: string }) =>
        (await reviewOwnerAttention(db, { wake: wake as never }, scope)).retryAt };
    };
    const HOUR = 60 * 60_000;

    it("a role's decision card to the owner sets the CEO's deadline by itself, with no other notice", async () => {
      const f = await seed();
      const task = await f.issue({ assigneeAgentId: f.dev });
      const review = ownerReview();
      await start({ ownerAttention: review.ownerAttention });
      expect(deadlineOf(DELIVERY_QUEUES.ownerAttention)).toBeNull();
      const card = await issueThreadInteractionService(db).createFromRole({ id: task.id, companyId: f.companyId }, {
        kind: "request_confirmation", addresseeUserId: f.owner, idempotencyKey: `card/${randomUUID()}`,
        payload: { version: 1, prompt: "Ship build 3061?", nature: "decision" } } as never, { agentId: f.dev });
      await advance(1_500);
      const [saved] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card.id));
      expect(deadlineOf(DELIVERY_QUEUES.ownerAttention)).toBe(saved!.createdAt.getTime() + HOUR);
      expect(review.wake).not.toHaveBeenCalled();
      await advance(saved!.createdAt.getTime() + HOUR + 1_500 - Date.now());
      expect(review.wake.mock.calls.map(call => call[0])).toEqual([f.ceo]);
      // Woken once: nothing is left to look at.
      expect(deadlineOf(DELIVERY_QUEUES.ownerAttention)).toBeNull();
    });

    it("a task handed to a person in front of a role's task sets the CEO's deadline by itself", async () => {
      const f = await seed();
      const held = await f.issue({ status: "todo", assigneeAgentId: f.manager });
      const waiting = await f.issue({ assigneeAgentId: f.dev });
      const relation = await f.blocks(held.id, waiting.id);
      const review = ownerReview();
      await start({ ownerAttention: review.ownerAttention });
      expect(deadlineOf(DELIVERY_QUEUES.ownerAttention)).toBeNull();
      await issueService(db).update(held.id, { assigneeAgentId: null, assigneeUserId: f.owner });
      await advance(1_500);
      expect(deadlineOf(DELIVERY_QUEUES.ownerAttention)).toBe(relation.createdAt.getTime() + HOUR);
    });

    // A change of assignee, as above, also writes a company-wide recovery notice. A change of blockers writes only the
    // notice of its own task (notifyIssueGraphRecovery), which has to wake this review too.
    it("a person's task put in front of a role's task sets the CEO's deadline by itself, with no change of assignee", async () => {
      const f = await seed();
      const held = await f.issue({ status: "todo", assigneeUserId: f.owner, createdAt: new Date(Date.now() - HOUR) });
      const waiting = await f.issue({ status: "todo", assigneeAgentId: f.dev });
      const review = ownerReview();
      await start({ ownerAttention: review.ownerAttention });
      expect(deadlineOf(DELIVERY_QUEUES.ownerAttention)).toBeNull();
      await issueService(db).update(waiting.id, { blockedByIssueIds: [held.id] });
      await advance(1_500);
      const [relation] = await db.select().from(issueRelations).where(eq(issueRelations.relatedIssueId, waiting.id));
      expect(deadlineOf(DELIVERY_QUEUES.ownerAttention)).toBe(relation!.createdAt.getTime() + HOUR);
      expect(review.wake).not.toHaveBeenCalled();
    });

    it("an agent configuration write and an agent status change look at it again", async () => {
      const f = await seed();
      const task = await f.issue({ assigneeAgentId: f.dev });
      await issueThreadInteractionService(db).createFromRole({ id: task.id, companyId: f.companyId }, {
        kind: "request_confirmation", addresseeUserId: f.owner, idempotencyKey: `card/${randomUUID()}`,
        payload: { version: 1, prompt: "Ship build 3061?", nature: "decision" } } as never, { agentId: f.dev });
      const looks = vi.fn(async (_scope: { companyId: string }) => null);
      await start({ ownerAttention: looks });
      expect(looks).toHaveBeenCalledTimes(1);
      await agentService(db).update(f.ceo, { runtimeConfig: { heartbeat: { wakeOnDemand: false } } });
      await advance(31_000);
      expect(looks).toHaveBeenCalledTimes(2);
      await createAgentLifecycle(db).pauseAgent(f.ceo);
      await advance(31_000);
      expect(looks).toHaveBeenCalledTimes(3);
    });

    it("a pass that fails is run again by the server's own queue, and the CEO's deadline is not lost", async () => {
      const f = await seed();
      const task = await f.issue({ assigneeAgentId: f.dev });
      const card = await issueThreadInteractionService(db).createFromRole({ id: task.id, companyId: f.companyId }, {
        kind: "request_confirmation", addresseeUserId: f.owner, idempotencyKey: `card/${randomUUID()}`,
        payload: { version: 1, prompt: "Ship build 3061?", nature: "decision" } } as never, { agentId: f.dev });
      vi.mocked(reviewOwnerAttention).mockRejectedValueOnce(new Error("owner attention read failed"));
      await heartbeatService(db).registerIssueStateRecoveryWork(coordinator, () => true).ready;
      await advance(65_000);
      expect(errors.splice(0).flatMap(error => (error as AggregateError).errors.map(String))).toEqual(["Error: owner attention read failed"]);
      const [saved] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card.id));
      expect(deadlineOf(DELIVERY_QUEUES.ownerAttention)).toBe(saved!.createdAt.getTime() + HOUR);
    });
  });

  describe("a blocked task the dependency queue leaves out (STUDIO-0089)", () => {
    const MINUTE = 60_000;
    type Fixture = Awaited<ReturnType<typeof seed>>;
    /** The two pieces of the review that look at one task, with their wakes written down instead of sent. */
    const review = () => {
      const wake = vi.fn().mockResolvedValue(null);
      const tasks = [
        (scope: { companyId: string; issueId: string; onDeferredDeadline: (at: number) => void }) =>
          reconcileHeldCommentHandover(db, { ...scope, wake: wake as never }),
        (scope: { companyId: string; issueId: string; onDeferredDeadline: (at: number) => void }) =>
          relaunchUnansweredAgentQuestions(db, { ...scope, wake: wake as never }),
      ];
      return { wake, blockedTasks: (scope: { companyId: string }) => 
        reviewBlockedTasks(db, { tasks, company: async () => null }, scope) };
    };
    /** The Dev asks the CTO on its own task; the CTO was woken for it, its run succeeded, and it did not answer. */
    async function ask(f: Fixture, issueId: string) {
      const card = await issueThreadInteractionService(db).createFromRole({ id: issueId, companyId: f.companyId }, {
        kind: "ask_user_questions", addresseeAgentId: f.manager, title: "Which build do we ship?",
        payload: { version: 1, questions: [{ id: "build", prompt: "Which build do we ship?", selectionMode: "single",
          options: [{ id: "a", label: "3061" }, { id: "b", label: "3062" }] }] } } as never, { agentId: f.dev });
      const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card.id));
      await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.manager, source: "automation",
        triggerDetail: "system", reason: "interaction_pending", status: "completed", idempotencyKey: `interaction-pending:${card.id}`,
        payload: { issueId, interactionId: card.id, interactionKind: card.kind, mutation: "interaction" } });
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.manager, status: "succeeded",
        finishedAt: new Date(row!.createdAt.getTime() + 1_000),
        contextSnapshot: { issueId, interactionId: card.id, wakeReason: "interaction_pending" } } as never);
      return row!;
    }
    const held = (f: Fixture, issueId: string) => db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.dev,
      source: "automation", triggerDetail: "system", reason: "issue_dependencies_blocked", status: "skipped", finishedAt: new Date(),
      payload: { issueId, [HELD_DEPENDENCY_TRACE_KEY]: true } });
    const wakes = (wake: ReturnType<typeof review>["wake"]) => wake.mock.calls.map(call => [call[0], call[1].reason]);

    it.each([["no blocker", false], ["a blocker nobody finished", true]])(
      "with %s: the question a role asks on it is relaunched at its delay, then goes to the manager at the next one", async (_name, withBlocker) => {
        const f = await seed();
        const task = await f.issue({ status: "blocked", assigneeAgentId: f.dev });
        if (withBlocker) await f.blocks((await f.issue({ status: "todo", assigneeAgentId: f.manager })).id, task.id);
        const pieces = review();
        await start({ blockedTasks: pieces.blockedTasks });
        expect(deadlineOf(DELIVERY_QUEUES.blockedTaskReview)).toBeNull();
        const card = await ask(f, task.id);
        await advance(31_000);
        expect(deadlineOf(DELIVERY_QUEUES.blockedTaskReview)).toBe(card.createdAt.getTime() + 5 * MINUTE);
        expect(pieces.wake).not.toHaveBeenCalled();
        await advance(card.createdAt.getTime() + 5 * MINUTE + 1_500 - Date.now());
        expect(wakes(pieces.wake)).toEqual([[f.manager, UNANSWERED_QUESTION_RELAUNCH_REASON]]);
        const cards = () => db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, task.id));
        await advance(9 * MINUTE);
        expect(await cards()).toHaveLength(1);
        // The database keeps the real clock: date the manager's card on the test's, or it is relaunched as an old one.
        await db.execute(sql.raw(`alter table issue_thread_interactions alter column created_at set default '${new Date().toISOString()}'`));
        await advance(MINUTE + 31_000);
        expect((await cards()).filter(row => row.id !== card.id)).toEqual([
          expect.objectContaining({ addresseeAgentId: f.ceo, idempotencyKey: unansweredQuestionManagerKey(card.id), status: "pending" })]);
        expect(wakes(pieces.wake).slice(1)).toEqual([[f.ceo, "interaction_pending"]]);
      });

    it("with only cancelled blockers left: its held comment is handed over, and it is looked at again if that starts no run", async () => {
      const f = await seed();
      const task = await f.issue({ status: "blocked", assigneeAgentId: f.dev });
      const blocker = await f.issue({ status: "in_progress", assigneeAgentId: f.manager });
      await f.blocks(blocker.id, task.id);
      await held(f, task.id);
      const pieces = review();
      await start({ blockedTasks: pieces.blockedTasks });
      expect(pieces.wake).not.toHaveBeenCalled();
      await issueService(db).update(blocker.id, { status: "cancelled" });
      await advance(5_000);
      expect(wakes(pieces.wake)).toEqual([[f.dev, "issue_commented"]]);
      expect(pieces.wake.mock.calls[0]![1].payload).toMatchObject({ issueId: task.id, cancelledBlockerIssueId: blocker.id });
      // The wake started no run: the wait before the next one, and that one at its end.
      const [attempt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.reason, HELD_HANDOVER_BACKSTOP_ATTEMPT_REASON));
      const next = attempt!.requestedAt.getTime() + HELD_HANDOVER_BACKSTOP_FIRST_WAIT_MS;
      expect(deadlineOf(DELIVERY_QUEUES.blockedTaskReview)).toBe(next);
      await advance(next + 1_500 - Date.now());
      expect(wakes(pieces.wake)).toEqual([[f.dev, "issue_commented"], [f.dev, "issue_commented"]]);
    });

    it("reads only the blocked tasks a piece can act on, and none of the dependency queue's", async () => {
      const f = await seed();
      const role = { status: "blocked", assigneeAgentId: f.dev } as const;
      const open = await f.issue({ status: "todo", assigneeAgentId: f.manager });
      const done = await f.issue({ status: "done", assigneeAgentId: f.manager });
      const cancelled = await f.issue({ status: "cancelled", assigneeAgentId: f.manager });
      const behind = async (blockerId: string) => { const task = await f.issue(role); await f.blocks(blockerId, task.id); return task; };
      for (let count = 0; count < 5; count += 1) { await f.issue(role); await behind(open.id); }
      const asked = [await f.issue(role), await behind(open.id), await behind(cancelled.id)];
      const resolved = await behind(done.id), hidden = await f.issue({ ...role, hiddenAt: new Date() });
      const persons = await f.issue({ status: "blocked", assigneeUserId: f.owner }), working = await f.issue({ assigneeAgentId: f.dev });
      for (const task of [...asked, resolved, hidden, persons, working]) await ask(f, task.id);
      const old = await f.issue(role);
      await db.update(issueThreadInteractions).set({ createdAt: new Date(Date.now() - 25 * 60 * MINUTE) })
        .where(eq(issueThreadInteractions.id, (await ask(f, old.id)).id));
      const heldFree = [await f.issue(role), await behind(cancelled.id)];
      for (const task of [...heldFree, await behind(open.id), await behind(done.id)]) await held(f, task.id);
      const expected = [...asked, ...heldFree].map(task => task.id).sort();
      expect((await listBlockedTasksToReview(db, { companyId: f.companyId })).map(row => row.id)).toEqual(expected);
      expect((await listBlockedTasksToReview(db, { companyId: f.companyId, after: expected[1], limit: 2 })).map(row => row.id))
        .toEqual(expected.slice(2, 4));
      expect(await listBlockedTasksToReview(db, { companyId: randomUUID() })).toEqual([]);
    });

    it("is reviewed by the server's own registration", async () => {
      const f = await seed();
      const task = await f.issue({ status: "blocked", assigneeAgentId: f.dev });
      const question = await ask(f, task.id);
      // The server's card to the manager's manager, whose question was answered since: the review withdraws it.
      const interactions = issueThreadInteractionService(db);
      const own = await interactions.create({ id: task.id, companyId: f.companyId }, { kind: "ask_user_questions",
        addresseeAgentId: f.ceo, idempotencyKey: unansweredQuestionManagerKey(question.id), title: "No answer", continuationPolicy: "none",
        payload: { version: 1, questions: [{ id: "decision", prompt: "What do you decide?", selectionMode: "single",
          options: [{ id: "take_over", label: "I take it from here" }] }] } } as never,
        { systemId: "unanswered-agent-question" }, { supersedePendingSiblingInteractions: false });
      await db.update(issueThreadInteractions).set({ status: "answered" }).where(eq(issueThreadInteractions.id, question.id));
      await heartbeatService(db).registerIssueStateRecoveryWork(coordinator, () => true).ready;
      await advance(1_500);
      const [after] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, own.id));
      expect(after!.status).not.toBe("pending");
    });
  });

  // Production, 29 Nov 2026: ten tasks behind one left in backlog for 60 hours. The official dependency queue holds only
  // the tasks whose blockers are all done: none of these reaches it.
  describe("a blocked task whose blocker nothing moves (STUDIO-0121)", () => {
    const MINUTE = 60_000;
    /** The review as the server runs it, over a queue that writes each wake request in the state given. */
    const review = (companyId: string, status: "queued" | "skipped") => {
      const wake = vi.fn(async (agentId: string, input: Record<string, any>) => {
        const [row] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: input.source,
          triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload, idempotencyKey: input.idempotencyKey,
          status, requestedAt: new Date() }).returning();
        return status === "queued" ? { id: randomUUID(), wakeupRequestId: row!.id } : null;
      });
      const recovery = recoveryService(db, { enqueueWakeup: wake as never });
      return { wake, blockedTasks: (scope: { companyId: string }) =>
        reviewBlockedTasks(db, { tasks: [], company: recovery.wakeRolesForBlockedTasks }, scope) };
    };
    const wakes = (wake: ReturnType<typeof review>["wake"]) => wake.mock.calls.map(call => [call[0], call[1].payload.issueId, call[1].payload.rule]);
    const deadline = () => deadlineOf(DELIVERY_QUEUES.blockedTaskReview);

    it("left in backlog: its assignee is woken once, and nothing polls the task after that", async () => {
      const f = await seed();
      const blocker = await f.issue({ status: "backlog", assigneeAgentId: f.manager });
      const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: new Date(Date.now() - 60 * MINUTE) });
      await f.blocks(blocker.id, blocked.id);
      const pieces = review(f.companyId, "queued");
      await start({ blockedTasks: pieces.blockedTasks });
      expect(wakes(pieces.wake)).toEqual([[f.manager, blocker.id, "blocker_assignee"]]);
      // Its run ends and the blocker still sits in backlog: the same state, not woken twice.
      await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.companyId, f.companyId));
      await issueService(db).update(blocked.id, { title: "Still blocked" });
      await advance(12 * MINUTE);
      expect(wakes(pieces.wake)).toHaveLength(1);
      expect(deadline()).toBeNull();
    });

    it.each([["no blocker", null], ["a cancelled blocker only", "cancelled"]])(
      "with %s: the assignee's manager is woken at the end of the grace period, with no other notice", async (_name, status) => {
        const f = await seed();
        const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: new Date() });
        if (status) await f.blocks((await f.issue({ status, assigneeAgentId: f.manager })).id, blocked.id);
        const pieces = review(f.companyId, "queued");
        await start({ blockedTasks: pieces.blockedTasks });
        expect(deadline()).toBe(blocked.blockedTransitionAt!.getTime() + 10 * MINUTE);
        expect(pieces.wake).not.toHaveBeenCalled();
        await advance(10 * MINUTE);
        expect(wakes(pieces.wake)).toEqual([[f.manager, blocked.id, "assignee_manager"]]);
      });

    // STUDIO-0124: production, TR-4654, 1 Dec 2026: the same notice was written at each attempt of a refused wake.
    it("a refused wake is tried three times on its own deadlines, under one notice", async () => {
      const f = await seed();
      await db.update(agents).set({ reportsTo: null }).where(eq(agents.id, f.dev));
      const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: new Date(Date.now() - 60 * MINUTE) });
      const pieces = review(f.companyId, "skipped");
      await start({ blockedTasks: pieces.blockedTasks });
      expect(pieces.wake).toHaveBeenCalledTimes(1);
      await advance(45 * MINUTE);
      expect(wakes(pieces.wake)).toEqual(Array.from({ length: 3 }, () => [f.ceo, blocked.id, "ceo"]));
      const notices = await db.select().from(issueComments).where(eq(issueComments.issueId, blocked.id));
      expect(notices).toHaveLength(1);
      expect(notices[0]!.body).toContain("CEO, you are woken once");
      expect(new Set(pieces.wake.mock.calls.map(call => call[1].payload.commentId))).toEqual(new Set([notices[0]!.id]));
      // Given up after the third attempt: the Board entry stays, nothing polls the task.
      expect(deadline()).toBeNull();
    });
  });
});
