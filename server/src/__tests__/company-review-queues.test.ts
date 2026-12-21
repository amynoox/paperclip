import { randomUUID } from "node:crypto";
import { setImmediate as immediate } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, issueRelations, issueThreadInteractions, issues,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { agentService } from "../services/agents.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES, type DeliveryQueue } from "../services/delivery-work-notifications.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { issueService } from "../services/issues.js";
import { reviewOwnerAttention } from "../services/recovery/owner-attention.js";
import { registerIssueRecoveryWork } from "../services/recovery/work.js";

vi.setConfig({ testTimeout: 120_000 });

// Our company reviews run from the recovery work registration, on the notices the product itself writes. Every test
// here goes through that registration (load, then check): a review called directly would not show that nothing calls it.
describe("the company reviews of the recovery work", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let coordinator: ReturnType<typeof createDeliveryWorkCoordinator>;
  const errors: unknown[] = [];
  const passes = new Set<Promise<unknown>>();
  const deadlines = new Map<DeliveryQueue, () => number | null>();
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("company-review-queues-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  beforeEach(() => {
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
  });
});
