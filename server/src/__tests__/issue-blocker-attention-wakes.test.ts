import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, agentWakeupRequests, companies, createDb, issueComments, issueRelations, issues, type Db } from "@paperclipai/db";
import { attentionService } from "../services/attention.js";
import {
  BLOCKER_ATTENTION_ROLE_WOKEN_ACTION, BLOCKER_ATTENTION_WAKE_REASON, wakeRolesForBlockerAttention,
} from "../services/recovery/blocker-attention-wakes.js";
import { ownerAttentionBlockerKey, reviewOwnerAttention } from "../services/recovery/owner-attention.js";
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
    // STUDIO-0127: one role woken (one wake) for the two tasks of the same stuck blocker.
    expect(first).toMatchObject({ needsAttention: 2, woken: 1, tasksNamed: 2, alreadyWoken: 0 });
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
    expect(notice!.body).toContain("Feedback Manager, you are woken once");
    expect(notice!.body).toContain("You are its assignee");
    expect(notice!.body).toContain(blockedA.identifier!);
    expect(notice!.body).toContain(blockedB.identifier!);

    // STUDIO-0127: each blocked task the wake was sent for keeps its own trace of the same wake.
    const logged = [...await roleWokenRows(blockedA.id), ...await roleWokenRows(blockedB.id)];
    expect(logged).toHaveLength(2);
    for (const row of logged) {
      expect(row.details).toMatchObject({ outcome: "woken", rule: "blocker_assignee", wokenAgentId: f.feedback,
        wakeupRequestId: expect.any(String), runId: expect.any(String) });
    }
    expect(new Set(logged.map(row => (row.details as Record<string, unknown>).wakeupRequestId)).size).toBe(1);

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

  // STUDIO-0127: production, 30 Nov 2026: the first pass alone would have woken up to 20 roles at once, one wake and
  // one notice per blocked task, and every task of a chain was handled, not only its root.
  it("a role responsible for three stuck tasks in one pass gets one wake and one notice that names the three", async () => {
    const f = await fixture("BAT");
    // The Loner has no manager: the CEO is the role for each of the three tasks.
    const stuck = [
      await f.issue({ title: "First stuck", status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: anHourAgo() }),
      await f.issue({ title: "Second stuck", status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: anHourAgo() }),
      await f.issue({ title: "Third stuck", status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: anHourAgo() }),
    ];
    const doneBlocker = await f.issue({ status: "done" });
    await f.blocks(doneBlocker.id, stuck[2]!.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);

    const first = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(first).toMatchObject({ needsAttention: 3, woken: 1, tasksNamed: 3 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ agentId: f.ceo, input: {
      payload: { issueId: stuck[0]!.id, rule: "ceo", blockedIssueId: stuck[0]!.id },
      contextSnapshot: { issueId: stuck[0]!.id, wakeReason: "issue_commented" },
    } });
    expect(calls[0]!.input.idempotencyKey).toMatch(new RegExp(`^blocker_attention:role:${f.ceo}:[0-9a-f]{16}$`));
    expect(calls[0]!.input.payload.stateKeys).toHaveLength(3);
    // One notice, on the first blocked task of the list, naming the three.
    const notices = await db.select().from(issueComments).where(eq(issueComments.companyId, f.companyId));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ id: calls[0]!.input.contextSnapshot.commentId, issueId: stuck[0]!.id });
    expect(notices[0]!.body).toContain("CEO, you are woken once for 3 pieces of blocked work");
    for (const task of stuck) expect(notices[0]!.body).toContain(task.identifier!);
    for (const task of stuck) {
      const [row] = await roleWokenRows(task.id);
      expect(row!.details).toMatchObject({ outcome: "woken", wokenAgentId: f.ceo, targetIssueId: stuck[0]!.id,
        wakeIdempotencyKey: calls[0]!.input.idempotencyKey });
    }

    // Each state stays woken once: the run ends, nothing moved, nobody is woken again, and the Board is clear.
    await settleWakes(f.companyId);
    const again = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(again).toMatchObject({ needsAttention: 3, woken: 0, alreadyWoken: 3 });
    expect(calls).toHaveLength(1);
    expect(await boardBlockerEntries(f.companyId)).toEqual([]);
    // A changed state wakes again, for that task alone.
    await db.update(issues).set({ blockedTransitionAt: new Date(Date.now() - 30 * 60_000) }).where(eq(issues.id, stuck[1]!.id));
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.input.payload).toMatchObject({ issueId: stuck[1]!.id, stateKeys: [calls[1]!.input.idempotencyKey] });
  });

  it("a role assignee of two stuck blockers is woken once, on its first stuck task, for both", async () => {
    const f = await fixture("BAF");
    const blockerOne = await f.issue({ title: "Triage one", status: "backlog", assigneeAgentId: f.feedback });
    const blockerTwo = await f.issue({ title: "Triage two", status: "backlog", assigneeAgentId: f.feedback });
    const blockedOne = await f.issue({ status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: anHourAgo() });
    const blockedTwo = await f.issue({ status: "blocked", assigneeAgentId: f.cto, blockedTransitionAt: anHourAgo() });
    await f.blocks(blockerOne.id, blockedOne.id);
    await f.blocks(blockerTwo.id, blockedTwo.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ agentId: f.feedback, input: {
      payload: { issueId: blockerOne.id, rule: "blocker_assignee", blockerIssueId: blockerOne.id },
    } });
    expect(calls[0]!.input.payload.stateKeys).toHaveLength(2);
    const notices = await db.select().from(issueComments).where(eq(issueComments.companyId, f.companyId));
    expect(notices.map(notice => notice.issueId)).toEqual([blockerOne.id]);
    for (const task of [blockerOne, blockerTwo, blockedOne, blockedTwo]) expect(notices[0]!.body).toContain(task.identifier!);
    await settleWakes(f.companyId);
    expect(await boardBlockerEntries(f.companyId)).toEqual([]);
  });

  it("a chain A <- B <- C with A stuck in backlog wakes only A's role, and the notice names B and C", async () => {
    const f = await fixture("BAK");
    const a = await f.issue({ title: "Stuck root", status: "backlog", assigneeAgentId: f.feedback });
    const b = await f.issue({ title: "Behind the root", status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: anHourAgo() });
    const c = await f.issue({ title: "Behind B", status: "blocked", assigneeAgentId: f.cto, blockedTransitionAt: anHourAgo() });
    await f.blocks(a.id, b.id);
    await f.blocks(b.id, c.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const result = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(result).toMatchObject({ needsAttention: 2, behindRoot: 1, woken: 1, tasksNamed: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ agentId: f.feedback, input: { payload: { issueId: a.id, rule: "blocker_assignee", blockedIssueId: b.id } } });
    const [notice] = await db.select().from(issueComments).where(eq(issueComments.id, calls[0]!.input.contextSnapshot.commentId));
    expect(notice!.issueId).toBe(a.id);
    expect(notice!.body).toContain(b.identifier!);
    expect(notice!.body).toContain(`Also waiting behind it: ${c.identifier}`);
    // B, the root of the chain, carries the trace; C, behind it, wakes nobody on its own.
    const [rootRow] = await roleWokenRows(b.id);
    expect(rootRow!.details).toMatchObject({ outcome: "woken", behindIssueIds: [c.id] });
    expect(await roleWokenRows(c.id)).toEqual([]);
    await settleWakes(f.companyId);
    expect(await boardBlockerEntries(f.companyId)).toEqual([]);
  });

  it("a chain whose root is itself blocked wakes one role for the root only, and the tasks behind it leave the Board with it", async () => {
    const f = await fixture("BAL");
    const a = await f.issue({ title: "Blocked root", status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: anHourAgo() });
    const b = await f.issue({ title: "Behind the root", status: "blocked", assigneeAgentId: f.dev, blockedTransitionAt: anHourAgo() });
    const c = await f.issue({ title: "Behind B", status: "blocked", assigneeAgentId: f.cto, blockedTransitionAt: anHourAgo() });
    await f.blocks(a.id, b.id);
    await f.blocks(b.id, c.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const result = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(result).toMatchObject({ needsAttention: 3, behindRoot: 2, woken: 1, tasksNamed: 3 });
    // Before: the CEO for A's own state, and A's assignee for the state of B and C (A is their stuck blocker).
    expect(calls.map(call => [call.agentId, call.input.payload.issueId, call.input.payload.rule])).toEqual([[f.ceo, a.id, "ceo"]]);
    const [notice] = await db.select().from(issueComments).where(eq(issueComments.id, calls[0]!.input.contextSnapshot.commentId));
    expect(notice!.body).toContain(`Also waiting behind it: ${b.identifier}`);
    expect(notice!.body).toContain(c.identifier!);
    await settleWakes(f.companyId);
    expect(await boardBlockerEntries(f.companyId)).toEqual([]);
    const again = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(again).toMatchObject({ woken: 0, alreadyWoken: 1, behindRoot: 2 });
  });

  it("a visit of one blocked task evaluates its whole company: one wake for the role's tasks, the others paced", async () => {
    const f = await fixture("BAP");
    const stuck = [
      await f.issue({ status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: anHourAgo() }),
      await f.issue({ status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: anHourAgo() }),
    ];
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const pacing = { lastEvaluatedAt: new Map<string, number>(), recheckMs: 5 * 60_000 };
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId, issueId: stuck[1]!.id, pacing });
    const second = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId, issueId: stuck[0]!.id, pacing });
    expect(second).toMatchObject({ checked: 0, woken: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input.payload.stateKeys).toHaveLength(2);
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

  // STUDIO-0131: bench of studio.39, 2 Dec 2026: a blocker held by nobody in todo woke the CEO through owner-attention
  // (rule B) and again through this piece ten minutes later.
  it("stands down for a blocker state owner-attention already woke the CEO for, and the Board entry leaves with it", async () => {
    const f = await fixture("BAD");
    const blocker = await f.issue({ title: "Nobody holds it", status: "todo" });
    // The Loner has no manager: this piece's role for the task would be the CEO too.
    const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: anHourAgo() });
    await f.blocks(blocker.id, blocked.id);
    const ownerWake = vi.fn().mockResolvedValue({ id: randomUUID(), wakeupRequestId: randomUUID() });
    const owner = await reviewOwnerAttention(db, { wake: ownerWake as never },
      { companyId: f.companyId, now: new Date(Date.now() + 61 * 60_000) });
    expect(owner.woken).toBe(1);
    expect(ownerWake.mock.calls.map(call => [call[0], call[1].idempotencyKey])).toEqual([[f.ceo, ownerAttentionBlockerKey(blocker)]]);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const result = await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(result).toMatchObject({ needsAttention: 1, woken: 0, leftToOwnerAttention: 1 });
    expect(calls).toHaveLength(0);
    expect(await boardBlockerEntries(f.companyId)).toEqual([]);
    // Another state of the blocker (given to a role) is not covered by that wake: this piece takes it.
    await db.update(issues).set({ assigneeAgentId: f.feedback, status: "backlog" }).where(eq(issues.id, blocker.id));
    await wakeRolesForBlockerAttention(db, { enqueueWakeup }, { companyId: f.companyId });
    expect(calls.map(call => call.agentId)).toEqual([f.feedback]);
  });

  // STUDIO-0131: the queue keeps a wake behind the live run of the task's assignee and returns no run; before, this
  // piece read it as refused and sent it again ten minutes later.
  it("a wake the queue keeps behind the assignee's live run counts as woken, and is not sent again", async () => {
    const f = await fixture("BAK");
    const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: anHourAgo() });
    const kept: string[] = [];
    const queue = vi.fn(async (agentId: string, input: Record<string, any>) => {
      const [row] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId, source: input.source,
        triggerDetail: input.triggerDetail, reason: "issue_execution_deferred", status: "deferred_issue_execution",
        requestedByActorType: input.requestedByActorType, requestedByActorId: input.requestedByActorId,
        idempotencyKey: input.idempotencyKey, payload: { ...input.payload, _paperclipWakeContext: input.contextSnapshot } }).returning();
      kept.push(row!.id);
      return null;
    });
    const t0 = Date.now();
    const first = await wakeRolesForBlockerAttention(db, { enqueueWakeup: queue as never }, { companyId: f.companyId, now: new Date(t0) });
    expect(first).toMatchObject({ woken: 1, deferred: 0 });
    const [row] = await roleWokenRows(blocked.id);
    expect(row!.details).toMatchObject({ outcome: "woken", wokenAgentId: f.ceo, wakeupRequestId: kept[0], runId: null });
    expect((await wakeRolesForBlockerAttention(db, { enqueueWakeup: queue as never },
      { companyId: f.companyId, now: new Date(t0 + 11 * 60_000) })).woken).toBe(0);
    // Promoted after the assignee's run and served, the row reads `issue_execution_promoted`: still this piece's wake.
    await db.update(agentWakeupRequests).set({ status: "completed", reason: "issue_execution_promoted" }).where(eq(agentWakeupRequests.id, kept[0]!));
    const later = await wakeRolesForBlockerAttention(db, { enqueueWakeup: queue as never }, { companyId: f.companyId, now: new Date(t0 + 22 * 60_000) });
    expect(later).toMatchObject({ woken: 0, alreadyWoken: 1 });
    expect(queue).toHaveBeenCalledTimes(1);
    expect(await boardBlockerEntries(f.companyId)).toEqual([]);
  });

  it("gives back its next time worth a pass: the grace period's end, the pacing's end, the next page, a hold", async () => {
    const f = await fixture("BAD");
    const minute = 60_000;
    const at = (task: { blockedTransitionAt: Date | null }, minutes: number) => task.blockedTransitionAt!.getTime() + minutes * minute;
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const blocked = await f.issue({ status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: new Date() });
    const pacing = { lastEvaluatedAt: new Map<string, number>(), recheckMs: 5 * minute };
    const pass = (minutes: number, extra: Record<string, unknown> = {}) => wakeRolesForBlockerAttention(db,
      { enqueueWakeup, isSuppressed: async () => extra.held === true },
      { companyId: f.companyId, pacing, now: new Date(at(blocked, minutes)), ...extra });
    expect(await pass(1)).toMatchObject({ fresh: 1, woken: 0, retryAt: at(blocked, 10) });
    expect(await pass(10, { held: true })).toMatchObject({ woken: 0, deferred: 1, retryAt: at(blocked, 20) });
    expect(await pass(12)).toMatchObject({ checked: 0, retryAt: at(blocked, 15) });
    expect(await pass(20)).toMatchObject({ checked: 1, woken: 1, retryAt: null });
    expect(calls).toHaveLength(1);
    // A page that is full and evaluated something: the next one at once, then the first again, with nothing left due.
    await f.issue({ status: "blocked", assigneeAgentId: f.loner, blockedTransitionAt: blocked.blockedTransitionAt });
    expect(await pass(30, { maxIssues: 1 })).toMatchObject({ retryAt: at(blocked, 30) });
    expect(await pass(30, { maxIssues: 1 })).toMatchObject({ checked: 0, retryAt: at(blocked, 35) });
    expect(await pass(30, { maxIssues: 1 })).toMatchObject({ checked: 0, retryAt: at(blocked, 35) });
  });
});
