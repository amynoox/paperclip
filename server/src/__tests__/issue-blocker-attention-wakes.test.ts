import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, agentWakeupRequests, companies, createDb, issueComments, issueRelations, issues, type Db } from "@paperclipai/db";
import { attentionService } from "../services/attention.js";
import { recoveryService } from "../services/recovery/service.js";
import {
  BLOCKER_ATTENTION_ROLE_WOKEN_ACTION, BLOCKER_ATTENTION_WAKE_REASON, wakeRolesForBlockerAttention,
} from "../services/recovery/blocker-attention-wakes.js";
import { ROUTABLE_BLOCKED_ROLLOUT_AT } from "../services/routable-blocked.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_BLOCKER_ATTENTION_WAKES_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

// Production, 29 Nov 2026: about ten tasks of the CTO and the Quality Manager were blocked behind a Feedback Manager
// task left in backlog for 60+ hours; tasks were blocked with their only blocker done, or with no blocker. The
// blocker attention state only raised a Board inbox entry, and no role was woken.
(support.supported ? describe : describe.skip)("blocker_attention wakes (STUDIO-0121)", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("blocker-attention-wakes-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  const anHourAgo = () => new Date(Date.now() - 60 * 60_000);

  // Records each wake the way the queue does, so the idempotency check sees it.
  function wakeRecorder(companyId: string) {
    const calls: Array<{ agentId: string; input: Record<string, any> }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, input: Record<string, any>) => {
      calls.push({ agentId, input });
      const [row] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: input.source,
        triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload,
        idempotencyKey: input.idempotencyKey, status: "queued" }).returning();
      return { id: randomUUID(), wakeupRequestId: row.id };
    });
    return { calls, enqueueWakeup };
  }

  async function fixture(prefix: string) {
    const companyId = randomUUID();
    const [ceo, cto, dev, feedback, loner] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.insert(companies).values({ id: companyId, name: `Company ${prefix}`, issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values([
      { id: ceo, companyId, name: "CEO", role: "ceo", status: "idle", createdAt: new Date("2026-01-01T00:00:00Z") },
      { id: cto, companyId, name: "CTO", role: "cto", status: "idle", reportsTo: ceo },
      { id: dev, companyId, name: "Dev", role: "engineer", status: "idle", reportsTo: cto },
      { id: feedback, companyId, name: "Feedback Manager", role: "general", status: "idle", reportsTo: ceo },
      { id: loner, companyId, name: "Loner", role: "general", status: "idle" },
    ]);
    let counter = 0;
    const issue = async (input: Partial<typeof issues.$inferInsert>) => {
      counter += 1;
      const [row] = await db.insert(issues).values({ companyId, identifier: `${prefix}-${counter}`, issueNumber: counter,
        title: `Task ${counter}`, status: "todo", ...input }).returning();
      return row!;
    };
    const blocks = (blockerId: string, blockedId: string) =>
      db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: blockedId, type: "blocks" });
    return { companyId, ceo, cto, dev, feedback, loner, issue, blocks };
  }

  // The woken role's run ends without moving anything: its wake no longer counts as live work on the blocker.
  async function settleWakes(companyId: string) {
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.companyId, companyId));
  }

  async function roleWokenRows(issueId: string) {
    return db.select().from(activityLog).where(and(eq(activityLog.entityId, issueId),
      eq(activityLog.action, BLOCKER_ATTENTION_ROLE_WOKEN_ACTION)));
  }

  async function boardBlockerEntries(companyId: string) {
    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    return feed.items.filter(item => item.sourceKind === "blocker_attention");
  }

  it("wakes the assignee of a blocker left in backlog, once for every task it blocks, and not again on the next pass", async () => {
    const f = await fixture("BAW");
    const blocker = await f.issue({ title: "Feedback triage", status: "backlog", assigneeAgentId: f.feedback });
    const blockedA = await f.issue({ title: "CTO work", status: "blocked", assigneeAgentId: f.cto, blockedTransitionAt: anHourAgo() });
    const blockedB = await f.issue({ title: "Dev work", status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: anHourAgo() });
    await f.blocks(blocker.id, blockedA.id);
    await f.blocks(blocker.id, blockedB.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);

    const first = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(first).toMatchObject({ needsAttention: 2, woken: 1, alreadyWoken: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ agentId: f.feedback, input: {
      reason: BLOCKER_ATTENTION_WAKE_REASON,
      payload: { issueId: blocker.id, rule: "blocker_assignee", blockerIssueId: blocker.id, blockerStatus: "backlog", state: "needs_attention" },
      contextSnapshot: { issueId: blocker.id, wakeReason: "issue_commented", source: "issue.comment" },
    } });
    expect(calls[0]!.input.idempotencyKey).toMatch(new RegExp(`^blocker_attention:blocker:${blocker.id}:[0-9a-f]{16}$`));
    // The notice the woken role reads is on its own task, the blocker, and names the blocked work.
    const [notice] = await db.select().from(issueComments).where(eq(issueComments.id, calls[0]!.input.contextSnapshot.commentId));
    expect(notice).toMatchObject({ issueId: blocker.id, authorType: "system" });
    expect(notice!.body).toContain("Feedback Manager, you are its assignee");

    const logged = [...await roleWokenRows(blockedA.id), ...await roleWokenRows(blockedB.id)];
    expect(logged).toHaveLength(1);
    expect(logged[0]!.details).toMatchObject({ outcome: "woken", rule: "blocker_assignee", wokenAgentId: f.feedback,
      wakeupRequestId: expect.any(String), runId: expect.any(String) });

    // While the wake is queued the blocker has live work: nothing to do.
    const second = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(second).toMatchObject({ needsAttention: 0, woken: 0 });
    // The run ended and the blocker still sits in backlog: the same state, not woken twice, and off the Board.
    await settleWakes(f.companyId);
    const third = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(third).toMatchObject({ needsAttention: 2, woken: 0, alreadyWoken: 2 });
    expect(calls).toHaveLength(1);
    expect(await boardBlockerEntries(f.companyId)).toEqual([]);
  });

  // STUDIO-0124: production, TR-4654, 1 Dec 2026: « CEO, you are woken once » written at 20:40, 20:50 and 21:01 while
  // the CEO's wake was refused.
  it("a wake refused while the role cannot run yet: its notice is written once, and the next attempts reuse it", async () => {
    const f = await fixture("BAR");
    const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: anHourAgo() });
    const refused = vi.fn(async (agentId: string, input: Record<string, any>) => {
      await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId, source: input.source,
        triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload,
        idempotencyKey: input.idempotencyKey, status: "skipped" });
      return null;
    });
    const t0 = Date.now();
    for (const minutes of [0, 11, 22]) {
      await wakeRolesForBlockerAttention(db, { enqueueWakeup: refused as never }, { companyId: f.companyId, now: new Date(t0 + minutes * 60_000) });
    }
    expect(refused).toHaveBeenCalledTimes(3);
    expect(refused.mock.calls.every(call => call[0] === f.ceo)).toBe(true);
    const notices = await db.select().from(issueComments).where(eq(issueComments.issueId, blocked.id));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain("CEO, you are woken once");
    expect(new Set(refused.mock.calls.map(call => call[1].payload.commentId))).toEqual(new Set([notices[0]!.id]));
  });

  it("wakes again when the blocking state changes (the stuck blocker is given to another role)", async () => {
    const f = await fixture("BAN");
    const blocker = await f.issue({ status: "backlog", assigneeAgentId: f.feedback });
    const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: anHourAgo() });
    await f.blocks(blocker.id, blocked.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    await settleWakes(f.companyId);
    await db.update(issues).set({ assigneeAgentId: f.loner }).where(eq(issues.id, blocker.id));
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    await settleWakes(f.companyId);
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(calls.map(call => call.agentId)).toEqual([f.feedback, f.loner]);
    expect(calls[0]!.input.idempotencyKey).not.toBe(calls[1]!.input.idempotencyKey);
  });

  it("skips a paused blocker assignee and wakes the blocked assignee's direct manager on the blocked task", async () => {
    const f = await fixture("BAM");
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.feedback));
    const blocker = await f.issue({ status: "backlog", assigneeAgentId: f.feedback });
    const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: anHourAgo() });
    await f.blocks(blocker.id, blocked.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ agentId: f.cto, input: {
      payload: { issueId: blocked.id, rule: "assignee_manager", blockedIssueId: blocked.id, blockerIssueId: blocker.id },
      contextSnapshot: { issueId: blocked.id, wakeReason: "issue_commented" },
    } });
    const [row] = await roleWokenRows(blocked.id);
    expect(row!.details).toMatchObject({ rule: "assignee_manager", wokenAgentId: f.cto,
      skipped: [{ rule: "blocker_assignee", agentId: f.feedback, reason: "paused" }] });
  });

  it("wakes the manager when the only blocker is done, and the CEO when the assignee has no manager and there is no blocker", async () => {
    const f = await fixture("BAC");
    const doneBlocker = await f.issue({ status: "done", assigneeAgentId: f.feedback });
    const blockedByDone = await f.issue({ status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: anHourAgo() });
    await f.blocks(doneBlocker.id, blockedByDone.id);
    const blockedByNothing = await f.issue({ status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: anHourAgo() });
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    const byIssue = new Map(calls.map(call => [call.input.payload.blockedIssueId, call]));
    expect(byIssue.get(blockedByDone.id)).toMatchObject({ agentId: f.cto, input: { payload: { rule: "assignee_manager" } } });
    expect(byIssue.get(blockedByNothing.id)).toMatchObject({ agentId: f.ceo, input: { payload: { rule: "ceo", blockerIssueId: null } } });
    expect(byIssue.get(blockedByNothing.id)!.input.idempotencyKey).toMatch(new RegExp(`^blocker_attention:issue:${blockedByNothing.id}:`));
  });

  it("keeps the Board entry while nobody can be woken, and hides it once a role is woken", async () => {
    const f = await fixture("BAB");
    await db.update(agents).set({ status: "paused" }).where(eq(agents.companyId, f.companyId));
    const blocker = await f.issue({ status: "backlog", assigneeAgentId: f.feedback });
    const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: anHourAgo() });
    await f.blocks(blocker.id, blocked.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);

    const nobody = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(nobody).toMatchObject({ woken: 0, deferred: 1 });
    expect(calls).toHaveLength(0);
    const [deferred] = await roleWokenRows(blocked.id);
    expect(deferred!.details).toMatchObject({ outcome: "deferred", deferredReason: "no_invokable_role" });
    expect((await boardBlockerEntries(f.companyId)).map(item => item.subject.id)).toEqual([blocker.id]);
    // The same state is noted once.
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(await roleWokenRows(blocked.id)).toHaveLength(1);

    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.ceo));
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(calls.map(call => [call.agentId, call.input.payload.rule])).toEqual([[f.ceo, "ceo"]]);
    expect(await boardBlockerEntries(f.companyId)).toEqual([]);
  });

  it("wakes nobody when the Board must decide the unblock, and leaves fresh blocks alone", async () => {
    const f = await fixture("BAO");
    const blocker = await f.issue({ status: "backlog", assigneeAgentId: f.feedback });
    const ownerDecision = await f.issue({ status: "blocked", assigneeAgentId: f.dev,
      blockedTransitionAt: new Date(Math.max(Date.now() - 60 * 60_000, ROUTABLE_BLOCKED_ROLLOUT_AT.getTime())),
      unblockDescriptor: { owner: "board", action: "Approve the budget" } });
    const fresh = await f.issue({ status: "blocked", assigneeAgentId: f.cto, blockedTransitionAt: new Date() });
    await f.blocks(blocker.id, ownerDecision.id);
    const otherBlocker = await f.issue({ status: "backlog", assigneeAgentId: f.loner });
    await f.blocks(otherBlocker.id, fresh.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const result = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(result).toMatchObject({ ownerDecision: 1, fresh: 1, woken: 0 });
    expect(calls).toHaveLength(0);
    expect((await boardBlockerEntries(f.companyId)).length).toBeGreaterThan(0);
  });

  it("runs from the periodic dependency pass of the recovery service, per blocked task", async () => {
    const f = await fixture("BAR");
    const blocker = await f.issue({ status: "backlog", assigneeAgentId: f.feedback });
    const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: anHourAgo() });
    await f.blocks(blocker.id, blocked.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const service = recoveryService(db, { enqueueWakeup: enqueueWakeup as never });
    await service.reconcileResolvedDependencyWakeBackstop({ companyId: f.companyId, issueId: blocked.id });
    await settleWakes(f.companyId);
    await service.reconcileResolvedDependencyWakeBackstop({ companyId: f.companyId, issueId: blocked.id });
    expect(calls.filter(call => call.input.reason === BLOCKER_ATTENTION_WAKE_REASON).map(call => call.agentId)).toEqual([f.feedback]);
    expect(await boardBlockerEntries(f.companyId)).toEqual([]);
  });
});
