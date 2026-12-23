import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { activityLog, agents, agentWakeupRequests, approvals, companies, createDb, heartbeatRuns, issueApprovals, issueRelations } from "@paperclipai/db";
import { attentionService } from "../services/attention.js";
import {
  AGENT_LIFECYCLE_STOP_REASON, AGENT_PAUSE_STOP_REASON, BUDGET_PAUSE_STOP_REASON,
} from "../services/governance-pause-stop.js";
import { issueService } from "../services/issues.js";
import { latestAgentWorkRunOnTask, latestAgentWorkRunsOnTasks } from "../services/latest-agent-run.js";
import { PAUSE_CUT_WORK_NOT_CONTINUED } from "../services/pause-resume-continuation.js";
import { reviewsLeftToTheirRole } from "../services/review-waits-for-role.js";
import { createAttentionServiceHarness, describeAttentionEmbeddedPostgres } from "./helpers/attention-service-harness.js";

const SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;

// STUDIO-0185: a pause of every role left tasks in review whose answer the owner had already given. Each one asked the
// owner again, and left the feed by itself once its role worked again.
describeAttentionEmbeddedPostgres("a review that only waits for its role", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => { db = h.db; });
  const { insertIssue, pendingUserExecutionState, pendingAgentExecutionState } = h;

  let now = 0;
  beforeEach(() => { now = Date.now(); });
  const ago = (ms: number) => new Date(now - ms);

  /** A company with no feed entry of its own: the harness's broken agent is made healthy. */
  async function seed(prefix = "RWR") {
    const company = await h.seedCompany(prefix);
    await db.update(agents).set({ status: "idle", errorReason: null }).where(eq(agents.id, company.errorAgentId));
    return company;
  }
  const review = (companyId: string, assigneeAgentId: string | null, identifier = "RWR-1",
    more: Partial<Parameters<typeof insertIssue>[0]> = {}) => insertIssue({
    companyId, identifier, title: `Review ${identifier}`, status: "in_review", assigneeAgentId,
    createdAt: ago(3 * 24 * HOUR), updatedAt: ago(3 * HOUR), ...more });

  type AgentPatch = Partial<typeof agents.$inferInsert>;
  /** A role in a pause that started two hours ago. */
  const pause = (agentId: string, patch: AgentPatch = {}) => db.update(agents).set({
    status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"], pausedAt: ago(2 * HOUR), ...patch,
  }).where(eq(agents.id, agentId));
  /** A role made ready `liftedAgo` ago, after a pause that had started two hours ago. */
  const lift = (agentId: string, liftedAgo: number, pauseLifted: Record<string, unknown> = {
    pausedAt: ago(2 * HOUR).toISOString(), liftedAt: ago(liftedAgo).toISOString(),
  }) => db.update(agents).set({
    status: "idle", lifecycleState: "ready", lifecycleHolds: [], pausedAt: null,
    lifecycleOperation: { id: randomUUID(), hostComplete: true, completedPluginIds: [], attempts: 0, pauseLifted } as never,
  }).where(eq(agents.id, agentId));

  const stopResult = (reason: string, pauseStop: Record<string, unknown> | null, initiator = "system") => ({
    cancellation: { reason, source: "control_plane", expected: true, initiator: { type: initiator } },
    ...(pauseStop ? { pauseStop } : {}) });
  const MANUAL_STOP = stopResult(AGENT_LIFECYCLE_STOP_REASON, { holds: ["manual"], companyPauseReason: null });

  type RunPatch = Partial<typeof heartbeatRuns.$inferInsert>;
  type Work = { companyId: string; agentId: string; issueId: string };
  /** A run of the role on the task, ended `endedAgo` ago after ten minutes of work. Cut by the pause by default. */
  const run = (work: Work, endedAgo = 2 * HOUR - MINUTE, patch: RunPatch = {}) =>
    db.insert(heartbeatRuns).values({ companyId: work.companyId, agentId: work.agentId, status: "cancelled",
      contextSnapshot: { issueId: work.issueId }, createdAt: ago(endedAgo + 10 * MINUTE), startedAt: ago(endedAgo + 10 * MINUTE),
      finishedAt: ago(endedAgo), updatedAt: ago(endedAgo), resultJson: MANUAL_STOP, ...patch });
  /** A wake of the role for the task, refused `lostAgo` ago because the role was paused. */
  const lostWake = (work: Work, lostAgo = HOUR, patch: Partial<typeof agentWakeupRequests.$inferInsert> = {}) =>
    db.insert(agentWakeupRequests).values({ companyId: work.companyId, agentId: work.agentId, source: "automation",
      reason: "agent.not_invokable", status: "skipped", payload: { issueId: work.issueId },
      requestedAt: ago(lostAgo), finishedAt: ago(lostAgo), updatedAt: ago(lostAgo), ...patch });
  const cancelledWake = (error: string) => ({ reason: "issue_commented", status: "cancelled", error });

  /** The review and blocker entries of the owner's feed. The counts-only read must count exactly what the list shows. */
  async function entries(companyId: string, at = now) {
    const service = attentionService(db, { now: () => at });
    const feed = await service.list(companyId, { userId: "board-user" });
    const summary = await service.summary(companyId, { userId: "board-user" });
    expect(summary.totalCount).toBe(feed.totalCount);
    expect(summary.countsBySourceKind).toEqual(feed.countsBySourceKind);
    const keys = feed.items.map((item) => item.dedupKey).filter((key) => /^(review|blocker):/.test(key)).sort();
    return { keys, total: feed.totalCount };
  }
  const NONE = { keys: [], total: 0 };
  const shows = async (companyId: string, issueId: string, at = now) =>
    expect(await entries(companyId, at)).toEqual({ keys: [`review:${issueId}`], total: 1 });
  const hides = async (companyId: string, at = now) => expect(await entries(companyId, at)).toEqual(NONE);

  /** One review carried by the worker. */
  async function carried() {
    const { companyId, workerId, reviewerId } = await seed();
    const issueId = await review(companyId, workerId);
    return { companyId, agentId: workerId, reviewerId, issueId };
  }

  it("hides the row and its count while the role is paused, and leaves the review itself stalled", async () => {
    const work = await carried();
    await shows(work.companyId, work.issueId);
    await pause(work.agentId);
    await run(work);
    await hides(work.companyId);
    const attention = await issueService(db).listReviewAttention(work.companyId,
      [{ id: work.issueId, companyId: work.companyId, status: "in_review" }]);
    expect(attention.get(work.issueId)?.state).toBe("stalled");
  });

  it.each(["pausing", "resuming"] as const)("hides the review while the role is %s", async (lifecycleState) => {
    const work = await carried();
    await pause(work.agentId, { lifecycleState });
    await run(work);
    await hides(work.companyId);
  });

  it("reads the direct pause route's stop as a pause too", async () => {
    const work = await carried();
    await pause(work.agentId);
    await run(work, undefined, { resultJson: stopResult(AGENT_PAUSE_STOP_REASON, null) });
    await hides(work.companyId);
  });

  it("leaves a resumed role fifteen minutes, then gives the review and its count back", async () => {
    const work = await carried();
    await lift(work.agentId, 15 * MINUTE - SECOND);
    await run(work);
    await hides(work.companyId);
    await shows(work.companyId, work.issueId, now + SECOND);
    await shows(work.companyId, work.issueId, now + HOUR);
  });

  it("keeps the window when the resume already recorded that it did not continue the cut work", async () => {
    const work = await carried();
    await lift(work.agentId, 5 * MINUTE);
    await run(work);
    await db.insert(activityLog).values({ companyId: work.companyId, actorType: "system", actorId: "agent-lifecycle",
      agentId: work.agentId, action: PAUSE_CUT_WORK_NOT_CONTINUED, entityType: "issue", entityId: work.issueId,
      details: { reason: "not_held" } });
    await hides(work.companyId);
  });

  it("counts the window of each role from its own resume", async () => {
    const { companyId, workerId, reviewerId } = await seed();
    const first = await review(companyId, workerId, "RWR-1");
    const second = await review(companyId, reviewerId, "RWR-2");
    await lift(workerId, 10 * MINUTE);
    await lift(reviewerId, 2 * MINUTE);
    await run({ companyId, agentId: workerId, issueId: first });
    await run({ companyId, agentId: reviewerId, issueId: second });
    await hides(companyId);
    await shows(companyId, first, now + 6 * MINUTE);
    expect(await entries(companyId, now + 14 * MINUTE))
      .toEqual({ keys: [`review:${first}`, `review:${second}`].sort(), total: 2 });
  });

  it.each([
    ["refused during the pause", {}],
    ["cancelled by the pause stop before any run", cancelledWake(AGENT_LIFECYCLE_STOP_REASON)],
  ])("hides the review when the pause lost its wake: %s", async (_case, patch) => {
    const work = await carried();
    await pause(work.agentId);
    await run(work, 3 * HOUR, { status: "succeeded", resultJson: null });
    await lostWake(work, HOUR, patch);
    await hides(work.companyId);
  });

  it("dates a refused wake by its latest refusal", async () => {
    const work = await carried();
    await pause(work.agentId);
    await lostWake(work, 5 * HOUR, { updatedAt: ago(HOUR) });
    await hides(work.companyId);
  });

  it("follows the pending reviewer, not the assignee", async () => {
    const { companyId, workerId, reviewerId } = await seed();
    const issueId = await review(companyId, workerId, "RWR-1", { executionState: pendingAgentExecutionState(reviewerId) });
    await pause(reviewerId);
    await run({ companyId, agentId: workerId, issueId });
    await shows(companyId, issueId);
    await run({ companyId, agentId: reviewerId, issueId });
    await hides(companyId);
  });

  it("shows the review of a paused role when the pause took no work from it", async () => {
    const work = await carried();
    await pause(work.agentId);
    await shows(work.companyId, work.issueId);
    await run(work, HOUR, { status: "succeeded", resultJson: null });
    await shows(work.companyId, work.issueId);
  });

  it("does not take the proof of an earlier pause", async () => {
    const work = await carried();
    await pause(work.agentId);
    await run(work, 3 * HOUR);
    await lostWake(work, 3 * HOUR);
    await shows(work.companyId, work.issueId);
  });

  it("gives the review back after a day, although the role is still paused", async () => {
    const work = await carried();
    await pause(work.agentId, { pausedAt: ago(30 * HOUR) });
    await run(work, 24 * HOUR - MINUTE);
    await hides(work.companyId);
    await shows(work.companyId, work.issueId, now + 2 * MINUTE);
  });

  it("shows the review once a later run of the role ended normally", async () => {
    const work = await carried();
    await lift(work.agentId, 12 * MINUTE);
    await run(work);
    await lostWake(work, HOUR);
    await hides(work.companyId);
    await run(work, MINUTE, { status: "succeeded", resultJson: null, createdAt: ago(11 * MINUTE) });
    await shows(work.companyId, work.issueId);
  });

  it.each([
    ["succeeded with a pause record", { status: "succeeded" }],
    ["was cancelled by an operator", { resultJson: stopResult("Cancelled by operator", null, "user") }],
    ["was cancelled by a termination", { resultJson: stopResult(AGENT_LIFECYCLE_STOP_REASON, null) }],
  ])("shows the review when the latest run %s", async (_case, patch) => {
    const work = await carried();
    await pause(work.agentId);
    await run(work, undefined, patch);
    await shows(work.companyId, work.issueId);
  });

  it("shows the review when a budget caused the pause: the hold of the role", async () => {
    const work = await carried();
    await pause(work.agentId, { lifecycleHolds: ["manual", "budget"] });
    await run(work);
    await shows(work.companyId, work.issueId);
  });

  it.each([
    [stopResult(AGENT_LIFECYCLE_STOP_REASON, { holds: ["budget"], companyPauseReason: null })],
    [stopResult(AGENT_LIFECYCLE_STOP_REASON, { holds: ["company_paused"], companyPauseReason: "budget" })],
    [stopResult(BUDGET_PAUSE_STOP_REASON, null)],
  ])("shows the review when a budget caused the pause: the record of the run (%#)", async (resultJson) => {
    const work = await carried();
    await pause(work.agentId);
    await run(work, undefined, { resultJson });
    await shows(work.companyId, work.issueId);
  });

  it("shows the review when a budget caused the pause: the error of the wake", async () => {
    const work = await carried();
    await pause(work.agentId);
    await lostWake(work, HOUR, cancelledWake(BUDGET_PAUSE_STOP_REASON));
    await shows(work.companyId, work.issueId);
  });

  it.each([["budget", false], ["manual", true]] as const)("reads why the company is paused: %s", async (pauseReason, hidden) => {
    const work = await carried();
    await db.update(companies).set({ status: "paused", pauseReason }).where(eq(companies.id, work.companyId));
    await pause(work.agentId, { lifecycleHolds: ["company_paused"] });
    await lostWake(work);
    const left = await reviewsLeftToTheirRole(db, { companyId: work.companyId, issueIds: [work.issueId], now: new Date(now) });
    expect([...left]).toEqual(hidden ? [work.issueId] : []);
  });

  it("shows the review a person is expected on, even with a valid proof", async () => {
    const { companyId, workerId } = await seed();
    const participant = await review(companyId, workerId, "RWR-1", { executionState: pendingUserExecutionState("board-user") });
    const assigned = await review(companyId, null, "RWR-2",
      { assigneeUserId: "board-user", executionState: pendingAgentExecutionState(workerId) });
    await pause(workerId);
    for (const issueId of [participant, assigned]) await run({ companyId, agentId: workerId, issueId });
    expect(await entries(companyId)).toEqual({ keys: [`review:${participant}`, `review:${assigned}`].sort(), total: 2 });
    expect((await reviewsLeftToTheirRole(db, { companyId, issueIds: [participant, assigned], now: new Date(now) })).size).toBe(0);
  });

  it("leaves a review with a pending approval to its approval entry, paused role or not", async () => {
    const work = await carried();
    const approvalId = randomUUID();
    await db.insert(approvals).values({ id: approvalId, companyId: work.companyId, type: "request_board_approval",
      status: "pending", payload: { title: "Approve the plan" }, requestedByAgentId: work.agentId });
    await db.insert(issueApprovals).values({ companyId: work.companyId, issueId: work.issueId, approvalId });
    const read = async () => {
      const feed = await attentionService(db, { now: () => now }).list(work.companyId, { userId: "board-user" });
      return { keys: feed.items.map((item) => item.dedupKey).sort(), total: feed.totalCount, entries: await entries(work.companyId) };
    };
    const before = await read();
    expect(before.keys).toContain(`approval:${approvalId}`);
    await pause(work.agentId);
    await run(work);
    expect(await read()).toEqual(before);
  });

  it("does not take the proof of another agent", async () => {
    const work = await carried();
    await pause(work.agentId);
    await pause(work.reviewerId);
    await run({ ...work, agentId: work.reviewerId });
    await lostWake({ ...work, agentId: work.reviewerId });
    await shows(work.companyId, work.issueId);
  });

  it("never mixes two companies", async () => {
    const one = await seed("RWA"), two = await seed("RWB");
    const oneReview = await review(one.companyId, one.workerId, "RWA-1");
    const twoReview = await review(two.companyId, two.workerId, "RWB-1");
    await pause(one.workerId);
    await pause(two.workerId);
    // The second company's records name the first company's task, and the reverse for its own task.
    await run({ companyId: two.companyId, agentId: two.workerId, issueId: oneReview });
    await lostWake({ companyId: two.companyId, agentId: two.workerId, issueId: oneReview });
    await shows(one.companyId, oneReview);
    await shows(two.companyId, twoReview);

    await run({ companyId: one.companyId, agentId: one.workerId, issueId: oneReview });
    await hides(one.companyId);
    await shows(two.companyId, twoReview);
    const issueIds = [oneReview, twoReview];
    expect([...await reviewsLeftToTheirRole(db, { companyId: one.companyId, issueIds, now: new Date(now) })]).toEqual([oneReview]);
    expect([...await reviewsLeftToTheirRole(db, { companyId: two.companyId, issueIds, now: new Date(now) })]).toEqual([]);
  });

  it("shows the review when the start or the end of the pause is not known", async () => {
    const work = await carried();
    await run(work);
    await pause(work.agentId, { pausedAt: null });
    await shows(work.companyId, work.issueId);
    const pausedAt = ago(2 * HOUR).toISOString();
    for (const pauseLifted of [{ pausedAt }, { pausedAt, liftedAt: "soon" }, { pausedAt: null, liftedAt: ago(MINUTE).toISOString() }]) {
      await lift(work.agentId, MINUTE, pauseLifted);
      await shows(work.companyId, work.issueId);
    }
  });

  it("shows the review of a paused role when its records are not the pause's", async () => {
    const work = await carried();
    await pause(work.agentId);
    await run(work, HOUR, { status: "succeeded", resultJson: null });
    await shows(work.companyId, work.issueId);
    await lostWake(work, MINUTE, { reason: "issue_commented", status: "failed", error: "adapter unavailable" });
    await shows(work.companyId, work.issueId);
    await lostWake(work, MINUTE, { reason: "issue_execution_same_name" });
    await shows(work.companyId, work.issueId);
    // The same task with a wake the pause did lose.
    await lostWake(work, MINUTE);
    await hides(work.companyId);
  });

  it.each([
    ["its task", (issueId: string): RunPatch => ({ issueId, contextSnapshot: {} }), false],
    ["its native task", (issueId: string): RunPatch => ({ nativeIssueId: issueId, contextSnapshot: {} }), true],
    ["its context", (issueId: string): RunPatch => ({ contextSnapshot: { issueId } }), true],
  ])("finds the cut run by %s alone", async (_case, link, unbind) => {
    const work = await carried();
    await pause(work.agentId);
    await run(work, undefined, link(work.issueId));
    // The database fills the run's task from the two other links at insertion.
    if (unbind) await db.update(heartbeatRuns).set({ issueId: null }).where(eq(heartbeatRuns.agentId, work.agentId));
    await hides(work.companyId);
  });

  it("hides the review when the pause cut its run before the run started", async () => {
    const work = await carried();
    await pause(work.agentId);
    await run(work, undefined, { startedAt: null });
    await hides(work.companyId);
  });

  it("reads the same latest work as the reading of one task", async () => {
    const work = await carried();
    const same = async (createdAt: Date) => {
      const one = await latestAgentWorkRunOnTask(db, work);
      const many = (await latestAgentWorkRunsOnTasks(db, { companyId: work.companyId, tasks: [work] })).get(work.issueId);
      expect(one?.createdAt).toEqual(createdAt);
      expect(many?.createdAt).toEqual(createdAt);
      expect(many?.status).toBe(one?.status);
    };
    await pause(work.agentId);
    await run(work);
    const cut = ago(2 * HOUR + 9 * MINUTE);
    await same(cut);
    // A newer run retired before it started, and before the cut run ended, is no work: the cut run stays the latest.
    await run(work, 2 * HOUR, { startedAt: null, resultJson: null, createdAt: ago(2 * HOUR + MINUTE) });
    await same(cut);
    await hides(work.companyId);
    // One retired after the cut run ended is the latest attempt.
    await run(work, HOUR, { startedAt: null, resultJson: null, createdAt: ago(HOUR + MINUTE) });
    await same(ago(HOUR + MINUTE));
    await shows(work.companyId, work.issueId);
  });

  const block = (companyId: string, blockedId: string, ...blockerIds: string[]) => db.insert(issueRelations).values(
    blockerIds.map((issueId) => ({ companyId, issueId, relatedIssueId: blockedId, type: "blocks" as const })));
  const blocked = (companyId: string, identifier: string) => insertIssue({ companyId, identifier,
    title: `Blocked ${identifier}`, status: "blocked", createdAt: ago(3 * 24 * HOUR), updatedAt: ago(3 * HOUR) });

  it("hides the entry of the task the review alone blocks, with the review's own", async () => {
    const work = await carried();
    await block(work.companyId, await blocked(work.companyId, "RWR-9"), work.issueId);
    expect((await entries(work.companyId)).keys).toContain(`blocker:${work.issueId}`);
    await pause(work.agentId);
    await run(work);
    await hides(work.companyId);
  });

  it.each(["directly", "through another blocked task"])("hides the entry of a task only when every stalled review behind it, %s, is left to its role", async (how) => {
    const work = await carried();
    const other = await review(work.companyId, work.reviewerId, "RWR-2");
    const waiting = await blocked(work.companyId, "RWR-9");
    let behind = waiting;
    if (how !== "directly") {
      behind = await blocked(work.companyId, "RWR-8");
      await block(work.companyId, waiting, behind);
    }
    await block(work.companyId, behind, work.issueId, other);
    const { attention, stalledReviewIdsByRootId } = await issueService(db).listBlockerAttentionBatch(work.companyId,
      [{ id: waiting, companyId: work.companyId, parentId: null, identifier: "RWR-9", title: "Blocked RWR-9", status: "blocked",
        assigneeAgentId: null, assigneeUserId: null }]);
    expect(attention.get(waiting)).toMatchObject({ state: "stalled", stalledBlockerCount: how === "directly" ? 2 : 1 });
    expect([...stalledReviewIdsByRootId.get(waiting) ?? []].sort()).toEqual([work.issueId, other].sort());

    // One of the two is left to its role: the entry stays and names the other, whichever the graph sampled.
    await pause(work.agentId);
    await run(work);
    expect((await entries(work.companyId)).keys).toEqual([`blocker:${other}`, `review:${other}`]);
    await pause(work.reviewerId);
    await run({ ...work, agentId: work.reviewerId, issueId: other });
    await hides(work.companyId);
  });

  it("does not touch the entry of a blocker that needs a decision", async () => {
    const work = await carried();
    const cancelled = await insertIssue({ companyId: work.companyId, identifier: "RWR-2", title: "Cancelled blocker", status: "cancelled" });
    await block(work.companyId, await blocked(work.companyId, "RWR-9"), work.issueId, cancelled);
    await pause(work.agentId);
    await run(work);
    expect(await entries(work.companyId)).toEqual({ keys: [`blocker:${cancelled}`], total: 1 });
  });

  it("reads nothing without a task, no run nor wake without a pause, and no more for many tasks than for one", async () => {
    const { companyId, workerId, reviewerId } = await seed();
    const issueIds = [await review(companyId, workerId, "RWR-1"), await review(companyId, workerId, "RWR-2"),
      await review(companyId, reviewerId, "RWR-3")];
    let selects = 0;
    const counted = new Proxy(db, { get(target, property) {
      if (property === "select") selects += 1;
      const value = Reflect.get(target, property) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const read = async (ids: string[]) => {
      selects = 0;
      const left = await reviewsLeftToTheirRole(counted, { companyId, issueIds: ids, now: new Date(now) });
      return { left: [...left].sort(), selects };
    };
    expect(await read([])).toEqual({ left: [], selects: 0 });
    // The tasks, then their roles.
    expect(await read(issueIds)).toEqual({ left: [], selects: 2 });

    await pause(workerId);
    await pause(reviewerId);
    for (const [index, issueId] of issueIds.entries()) await run({ companyId, agentId: index < 2 ? workerId : reviewerId, issueId });
    const one = await read(issueIds.slice(0, 1)), all = await read([...issueIds, ...issueIds]);
    expect(one.left).toEqual(issueIds.slice(0, 1));
    expect(all).toEqual({ left: [...issueIds].sort(), selects: one.selects });
  });
});
