import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issueRecoveryActions,
  issueThreadInteractions, issues, projects,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { updateCompanySchema } from "@paperclipai/shared";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { addresseeWakeTarget, readOwnIssueInteractionWake } from "../services/addressee-wake-issue.js";
import { heartbeatService } from "../services/heartbeat.js";
import { deliverReconciledExecutions, markExecutionReconciliation, settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import {
  QUESTION_REDELIVERY_PENDING, QUESTION_REDELIVERY_SOURCE, questionRedeliveryKey, saveQuestionRedelivery,
} from "../services/recovery/question-redelivery.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import {
  UNANSWERED_QUESTION_MANAGER_ACTION, UNANSWERED_QUESTION_RELAUNCHED_ACTION, UNANSWERED_QUESTION_RELAUNCH_REASON,
  UNANSWERED_QUESTION_WAKE_REPLAYED_ACTION, readUnansweredQuestionSettings, relaunchUnansweredAgentQuestions,
  unansweredQuestionManagerKey, unansweredQuestionRelaunchKey, unansweredQuestionReplayKey,
} from "../services/recovery/unanswered-agent-question.js";

// STUDIO-0089: production, 22 Nov 2026, TR-2394. A card addressed to the CTO; the CTO was woken once, its run
// succeeded, it did not answer, and nothing woke it again: the card waited for hours.
describe("a question between roles left without an answer", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("unanswered-agent-question-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  type Fixture = Awaited<ReturnType<typeof seed>>;
  async function seed(opts: { governance?: Record<string, unknown>; manager?: boolean } = {}) {
    const companyId = randomUUID(), asker = randomUUID(), addressee = randomUUID(), manager = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Questions", defaultResponsibleUserId: "board",
      issuePrefix: `Q${companyId.slice(0, 6)}`, interactionResolverGovernance: (opts.governance ?? {}) as never });
    await db.insert(agents).values([
      { id: manager, companyId, name: "CEO", adapterType: "process", status: "idle", permissions: {} },
      { id: addressee, companyId, name: "CTO", adapterType: "process", status: "idle", permissions: {},
        reportsTo: opts.manager === false ? null : manager },
      { id: asker, companyId, name: "Dev Unity", adapterType: "process", status: "idle", permissions: {} },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Ship the build", status: "in_progress", assigneeAgentId: asker });
    return { companyId, asker, addressee, manager, issueId };
  }

  // The card, written by the product's own service, as one role asks another.
  async function ask(f: Fixture) {
    const card = await issueThreadInteractionService(db).create({ id: f.issueId, companyId: f.companyId }, {
      kind: "ask_user_questions", addresseeAgentId: f.addressee, title: "Which build do we ship?",
      payload: { version: 1, questions: [{ id: "build", prompt: "Which build do we ship?", selectionMode: "single",
        options: [{ id: "a", label: "3061" }, { id: "b", label: "3062" }] }] },
    } as never, { systemId: "unanswered-question-test" });
    await db.update(issueThreadInteractions).set({ createdByAgentId: f.asker }).where(eq(issueThreadInteractions.id, card.id));
    const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card.id));
    return row;
  }
  type Card = Awaited<ReturnType<typeof ask>>;
  const after = (card: Card, minutes: number) => new Date(card.createdAt.getTime() + minutes * 60_000);

  // What the card's creation leaves: its one wake of the addressee, in the state given.
  async function firstWake(f: Fixture, card: Card, status: string, onIssueId: string = f.issueId) {
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.addressee, source: "automation",
      triggerDetail: "system", reason: "interaction_pending", status, idempotencyKey: `interaction-pending:${card.id}`,
      payload: { issueId: onIssueId, interactionId: card.id, interactionKind: card.kind, mutation: "interaction" } }).returning();
    return wake;
  }
  /** A task of the addressee itself, where a card's wake may be delivered (the creation field of the card). */
  async function ownTaskOfAddressee(f: Fixture) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId: f.companyId, title: "The addressee's own task", status: "in_progress", assigneeAgentId: f.addressee });
    return id;
  }
  // A run of the addressee on the task, started by that wake.
  async function ran(f: Fixture, card: Card, status: string, extra: Record<string, unknown> = {}, onIssueId: string = f.issueId) {
    const live = ["queued", "running", "scheduled_retry"].includes(status);
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.addressee, status,
      createdAt: after(card, 0.5), finishedAt: live ? null : after(card, 1),
      contextSnapshot: { issueId: onIssueId, interactionId: card.id, wakeReason: "interaction_pending",
        ...(onIssueId !== f.issueId ? { interactionIssueId: f.issueId } : {}) }, ...extra } as never).returning();
    return run;
  }
  async function readAndDidNotAnswer(f: Fixture, card: Card) {
    await firstWake(f, card, "completed");
    await ran(f, card, "succeeded");
  }
  const spy = () => vi.fn().mockResolvedValue(null);
  async function pass(f: Fixture, card: Card, minutes: number, wake: ReturnType<typeof spy>, deadlines: number[] = []) {
    const outcomes = await relaunchUnansweredAgentQuestions(db, { companyId: f.companyId, issueId: f.issueId, now: after(card, minutes),
      wake: wake as never, onDeferredDeadline: at => { deadlines.push(at); } });
    return outcomes.find(outcome => outcome.interactionId === card.id)?.outcome ?? null;
  }
  const cardsOf = (f: Fixture) => db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.issueId));
  const saidOf = async (f: Fixture, action: string) => (await db.select().from(activityLog).where(and(
    eq(activityLog.companyId, f.companyId), eq(activityLog.entityId, f.issueId), eq(activityLog.action, action)))).map(row => row.details);
  const wakesTo = (wake: ReturnType<typeof spy>, agentId: string) => wake.mock.calls.filter(call => call[0] === agentId).map(call => call[1]);

  async function completedCardRuns(f: Fixture, card: Card) {
    await ran(f, card, "succeeded", { startedAt: after(card, 0.5) });
    await ran(f, card, "succeeded", {
      startedAt: after(card, 6), finishedAt: after(card, 7),
      contextSnapshot: { issueId: f.issueId, interactionId: card.id, wakeReason: "interaction_pending", interactionRelaunch: 1 },
    });
  }
  const redeliver = (f: Fixture, card: Card) => saveQuestionRedelivery(db, {
    companyId: f.companyId, issueId: f.issueId, interactionId: card.id,
  });
  const redeliveryRows = (f: Fixture, card: Card) => db.select().from(agentWakeupRequests)
    .where(and(eq(agentWakeupRequests.companyId, f.companyId),
      eq(agentWakeupRequests.idempotencyKey, questionRedeliveryKey(f.issueId, card.id))));
  const configureProcess = async (f: Fixture) => {
    const id = `owner-${f.companyId}`;
    await db.insert(authUsers).values({ id, name: "Question owner", email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalId: id, principalType: "user",
      status: "active", membershipRole: "owner" });
    await db.update(companies).set({ defaultResponsibleUserId: id }).where(eq(companies.id, f.companyId));
    await db.update(agents).set({ adapterConfig: { command: process.execPath, args: ["-e", "process.exit(0)"], cwd: process.cwd() },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } })
      .where(eq(agents.id, f.addressee));
  };
  async function drainRedelivery(check: (heartbeat: ReturnType<typeof heartbeatService>) => Promise<void>) {
    const heartbeat = heartbeatService(db);
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true,
      onError: error => errors.push(error) });
    try {
      await heartbeat.registerDeferredReceiptWork(coordinator, () => true).ready;
      await check(heartbeat);
      expect(errors).toEqual([]);
    } finally {
      await coordinator.stop();
      await heartbeat.drainActiveRunExecutions();
    }
  }

  it("reconstructs one durable redelivery after a stop and keeps the same receipt across concurrent requests", async () => {
    const f = await seed();
    await configureProcess(f);
    const card = await ask(f);
    await completedCardRuns(f, card);
    const [one, two] = await Promise.all([redeliver(f, card), redeliver(f, card)]);
    expect([one.outcome, two.outcome].sort()).toEqual(["existing", "saved"]);
    const [saved] = await redeliveryRows(f, card);
    expect(saved).toMatchObject({ status: QUESTION_REDELIVERY_PENDING, runId: null, agentId: f.addressee,
      requestedByActorId: f.asker, payload: { interactionId: card.id, issueId: f.issueId } });
    // The saving process owns no worker. A new worker reconstructs from the database.
    await drainRedelivery(async heartbeat => {
      await vi.waitFor(async () => {
        const [wake] = await redeliveryRows(f, card);
        expect(wake.id).toBe(saved.id);
        expect(wake.runId).toBeTruthy();
      }, { timeout: 15_000 });
      await heartbeat.drainActiveRunExecutions();
    });
    const [delivered] = await redeliveryRows(f, card);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, delivered.runId!));
    expect(run).toMatchObject({ status: "succeeded", agentId: f.addressee, wakeupRequestId: saved.id,
      contextSnapshot: { interactionId: card.id, issueId: f.issueId, wakeReason: "interaction_pending", source: QUESTION_REDELIVERY_SOURCE } });
    expect(run.contextSnapshot).not.toHaveProperty("interactionRelaunch");
    expect(await redeliver(f, card)).toMatchObject({ outcome: "existing", wake: { id: saved.id, runId: run.id } });
    expect(await redeliveryRows(f, card)).toHaveLength(1);
    expect(await cardsOf(f)).toEqual([card]);
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue.assigneeAgentId).toBe(f.asker);
  });

  it("saves the redelivery when the ordinary relaunch finishes", async () => {
    const f = await seed();
    await configureProcess(f);
    const initialCard = await ask(f);
    const [card] = await db.update(issueThreadInteractions).set({ createdAt: after(initialCard, -10) })
      .where(eq(issueThreadInteractions.id, initialCard.id)).returning();
    await firstWake(f, card, "completed");
    await ran(f, card, "succeeded", { startedAt: after(card, 0.5) });
    const heartbeat = heartbeatService(db);
    const wake = vi.fn(heartbeat.wakeup);
    expect(await relaunchUnansweredAgentQuestions(db, {
      companyId: f.companyId, issueId: f.issueId, now: after(card, 5), wake,
    })).toEqual([{ interactionId: card.id, outcome: "relaunched" }]);
    const run = await wake.mock.results[0]?.value;
    expect(run?.contextSnapshot).toMatchObject({
      issueId: f.issueId, interactionId: card.id, interactionRelaunch: 1, wakeReason: "interaction_pending",
    });
    await heartbeat.drainActiveRunExecutions();
    const [finalRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(finalRun).toMatchObject({ status: "succeeded", agentId: f.addressee });
    const [saved] = await redeliveryRows(f, card);
    expect(saved).toMatchObject({ status: QUESTION_REDELIVERY_PENDING, agentId: f.addressee });
    // This test owns only the producer. Retire the receipt before other tests start their worker.
    await db.update(agentWakeupRequests).set({ status: "cancelled" }).where(eq(agentWakeupRequests.id, saved.id));
  });

  it("asks the manager at its due time while a redelivery waits, as without the redelivery, and names it", async () => {
    const f = await seed();
    const card = await ask(f);
    await completedCardRuns(f, card);
    await firstWake(f, card, "completed");
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    expect(await redeliver(f, card)).toMatchObject({ outcome: "saved" });
    const [saved] = await redeliveryRows(f, card);
    // Held behind a gate (here a tree hold, as the bench measured): the escalation does not wait for it at all.
    await db.update(agentWakeupRequests).set({ createdAt: after(card, 6), error: "issue_tree_hold_active" })
      .where(eq(agentWakeupRequests.id, saved.id));
    expect(await pass(f, card, 14, wake)).toBe("manager_not_due");
    expect(await pass(f, card, 15, wake)).toBe("manager_asked");
    const said = await saidOf(f, UNANSWERED_QUESTION_MANAGER_ACTION);
    expect(said.at(-1)).toMatchObject({ asked: true, redeliveryHeld: { wakeupRequestId: saved.id, gate: "issue_tree_hold_active" } });
    const managerCard = (await cardsOf(f)).find(row => row.id !== card.id)!;
    expect(JSON.stringify(managerCard.payload)).toContain("A last delivery of the question");
    expect(JSON.stringify(managerCard.payload)).toContain("issue_tree_hold_active");
    // The delivery itself goes on: it is admitted when its gate clears.
    expect((await redeliveryRows(f, card))[0]).toMatchObject({ status: QUESTION_REDELIVERY_PENDING });
  });

  it("asks the manager at the same due time with or without a waiting redelivery", async () => {
    const without = await seed();
    const plain = await ask(without);
    await completedCardRuns(without, plain);
    await firstWake(without, plain, "completed");
    const wake = spy();
    expect(await pass(without, plain, 5, wake)).toBe("relaunched");
    expect(await pass(without, plain, 15, wake)).toBe("manager_asked");

    const withIt = await seed();
    const card = await ask(withIt);
    await completedCardRuns(withIt, card);
    await firstWake(withIt, card, "completed");
    const wake2 = spy();
    expect(await pass(withIt, card, 5, wake2)).toBe("relaunched");
    expect(await redeliver(withIt, card)).toMatchObject({ outcome: "saved" });
    expect(await pass(withIt, card, 15, wake2)).toBe("manager_asked");
  });

  it("does not redeliver older exhausted questions during the regular scan", async () => {
    const f = await seed();
    const card = await ask(f);
    await completedCardRuns(f, card);
    await firstWake(f, card, "completed");
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    expect(await pass(f, card, 15, wake)).toBe("manager_asked");
    expect(await redeliveryRows(f, card)).toEqual([]);
  });

  it.each(["answered", "withdrawn"])("creates no wake when the card was already %s", async status => {
    const f = await seed();
    const card = await ask(f);
    await completedCardRuns(f, card);
    await db.update(issueThreadInteractions).set({ status, resolvedAt: after(card, 8) }).where(eq(issueThreadInteractions.id, card.id));
    expect(await redeliver(f, card)).toEqual({ outcome: "ineligible" });
    expect(await redeliveryRows(f, card)).toEqual([]);
    expect(await cardsOf(f)).toEqual([expect.objectContaining({ id: card.id, status, resolvedAt: after(card, 8) })]);
  });

  it.each(["answered", "withdrawn"])("cancels the saved receipt if the card is %s before admission", async status => {
    const f = await seed();
    const card = await ask(f);
    await completedCardRuns(f, card);
    expect(await redeliver(f, card)).toMatchObject({ outcome: "saved" });
    await db.update(issueThreadInteractions).set({ status, resolvedAt: after(card, 8) }).where(eq(issueThreadInteractions.id, card.id));
    await drainRedelivery(async () => {
      await vi.waitFor(async () => expect(await redeliveryRows(f, card)).toEqual([
        expect.objectContaining({ status: "cancelled", runId: null, error: "question_redelivery_no_longer_pending" }),
      ]), { timeout: 15_000 });
    });
    expect(await cardsOf(f)).toEqual([expect.objectContaining({ id: card.id, status, resolvedAt: after(card, 8) })]);
  });

  it.each(["answered", "withdrawn"])("never starts a queued redelivery after the card is %s", async status => {
    const f = await seed();
    await configureProcess(f);
    const card = await ask(f);
    await completedCardRuns(f, card);
    // Exercise the claim guard even when the named recipient already owns the issue.
    await db.update(issues).set({ assigneeAgentId: f.addressee }).where(eq(issues.id, f.issueId));
    const busyIssue = await ownTaskOfAddressee(f);
    const [busy] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.addressee,
      issueId: busyIssue, status: "running", startedAt: new Date(), contextSnapshot: { issueId: busyIssue } }).returning();
    expect(await redeliver(f, card)).toMatchObject({ outcome: "saved" });
    await drainRedelivery(async heartbeat => {
      const [runId] = await vi.waitFor(async () => {
        const [queued] = await redeliveryRows(f, card);
        expect(queued).toMatchObject({ status: "queued", runId: expect.any(String) });
        return [queued.runId!];
      }, { timeout: 15_000 });
      await db.update(issueThreadInteractions).set({ status, resolvedAt: after(card, 8) }).where(eq(issueThreadInteractions.id, card.id));
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, busy.id));
      await heartbeat.resumeQueuedRunsAfterDrain({ companyId: f.companyId });
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(run).toMatchObject({ status: "cancelled", startedAt: null });
    });
    expect(await cardsOf(f)).toEqual([expect.objectContaining({ id: card.id, status, resolvedAt: after(card, 8) })]);
  });

  it("requires two exact passages and an eligible agent audience", async () => {
    const f = await seed();
    const other = await seed();
    const card = await ask(f);
    await ran(f, card, "succeeded", { startedAt: after(card, 0.5) });
    const deferred = await firstWake(f, card, "deferred_issue_execution");
    expect(await redeliver(f, card)).toMatchObject({ outcome: "live", wake: { id: deferred.id } });
    await db.update(agentWakeupRequests).set({ status: "cancelled" }).where(eq(agentWakeupRequests.id, deferred.id));
    expect(await redeliver(f, card)).toEqual({ outcome: "ineligible" });
    await completedCardRuns(f, card);
    expect(await saveQuestionRedelivery(db, { companyId: f.companyId, issueId: other.issueId, interactionId: card.id }))
      .toEqual({ outcome: "ineligible" });
    expect(await saveQuestionRedelivery(db, { companyId: other.companyId, issueId: f.issueId, interactionId: card.id }))
      .toEqual({ outcome: "ineligible" });
    await db.update(issueThreadInteractions).set({ effectiveResolverPolicy: "human_only" }).where(eq(issueThreadInteractions.id, card.id));
    expect(await redeliver(f, card)).toEqual({ outcome: "ineligible" });
    expect(await redeliveryRows(f, card)).toEqual([]);
  });

  it("the addressee read and did not answer: it is woken again once the delay is over, through the real queue", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const heartbeat = heartbeatService(db);
    const wake = vi.fn((agentId: string, request: Parameters<typeof heartbeat.wakeup>[1]) => heartbeat.wakeup(agentId, request));
    const deadlines: number[] = [];
    expect(await pass(f, card, 4, wake as never, deadlines)).toBe("not_due");
    expect(wake).not.toHaveBeenCalled();
    expect(deadlines).toEqual([after(card, 5).getTime()]);

    expect(await pass(f, card, 5, wake as never)).toBe("relaunched");
    await new Promise(resolve => setTimeout(resolve, 500));
    const relaunches = (await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
      eq(agentWakeupRequests.agentId, f.addressee)))).filter(row => row.idempotencyKey === unansweredQuestionRelaunchKey(card.id));
    expect(relaunches).toHaveLength(1);
    expect(relaunches[0].reason).toBe(UNANSWERED_QUESTION_RELAUNCH_REASON);
    // Not refused, and not cancelled by dispatch because the addressee does not own the task.
    expect(relaunches[0].status).not.toBe("skipped");
    expect({ error: relaunches[0].error ?? "" }).not.toMatchObject({ error: expect.stringContaining("assignee changed") });
    expect(relaunches[0].payload).toMatchObject({ issueId: f.issueId, mutation: "interaction", interactionId: card.id,
      interactionKind: "ask_user_questions" });
    expect(wake.mock.calls[0][1]).toMatchObject({ contextSnapshot: { wakeReason: "interaction_pending", interactionId: card.id, issueId: f.issueId } });
    expect(await saidOf(f, UNANSWERED_QUESTION_RELAUNCHED_ACTION)).toEqual([expect.objectContaining({ interactionId: card.id, sent: true })]);
    // The card itself is untouched.
    const [still] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card.id));
    expect(still).toMatchObject({ status: "pending", updatedAt: card.updatedAt, resolvedAt: null });
    await heartbeat.drainActiveRunExecutions?.();
  });

  it("still no answer after the second delay: a card to the addressee's manager, with its wake through the real queue", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const heartbeat = heartbeatService(db);
    // The addressee's relaunch is not enqueued here, so that nothing of it is alive at the second delay.
    const wake = vi.fn((agentId: string, request: Parameters<typeof heartbeat.wakeup>[1]) =>
      agentId === f.manager ? heartbeat.wakeup(agentId, request) : Promise.resolve(null));
    expect(await pass(f, card, 5, wake as never)).toBe("relaunched");
    const deadlines: number[] = [];
    expect(await pass(f, card, 14, wake as never, deadlines)).toBe("manager_not_due");
    expect(deadlines).toEqual([after(card, 15).getTime()]);
    expect(await cardsOf(f)).toHaveLength(1);

    expect(await pass(f, card, 15, wake as never)).toBe("manager_asked");
    const cards = await cardsOf(f);
    expect(cards).toHaveLength(2);
    const asked = cards.find(row => row.id !== card.id)!;
    expect(asked).toMatchObject({ kind: "ask_user_questions", status: "pending", addresseeAgentId: f.manager, addresseeUserId: null,
      createdByAgentId: null, createdByUserId: null, idempotencyKey: unansweredQuestionManagerKey(card.id),
      title: "No answer: Which build do we ship?", continuationPolicy: "none" });
    expect((asked.payload as { questions: Array<{ prompt: string; options: Array<{ label: string }> }> }).questions).toEqual([
      expect.objectContaining({ prompt: 'CTO has not answered the question "Which build do we ship?" asked on this task. What do you decide?',
        options: [expect.objectContaining({ label: "I take it from here" }), expect.objectContaining({ label: "Leave it waiting" })] })]);
    // Nobody answered in the addressee's place, and its card is not closed.
    expect(cards.find(row => row.id === card.id)).toMatchObject({ status: "pending", result: null, resolvedAt: null });
    await new Promise(resolve => setTimeout(resolve, 500));
    const managerWakes = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
      eq(agentWakeupRequests.agentId, f.manager)));
    expect(managerWakes).toHaveLength(1);
    expect(managerWakes[0]).toMatchObject({ idempotencyKey: `interaction-pending:${asked.id}`, reason: "interaction_pending" });
    expect(managerWakes[0].status).not.toBe("skipped");
    expect({ error: managerWakes[0].error ?? "" }).not.toMatchObject({ error: expect.stringContaining("assignee changed") });
    expect(await saidOf(f, UNANSWERED_QUESTION_MANAGER_ACTION)).toEqual([expect.objectContaining({ interactionId: card.id, asked: true,
      managerAgentId: f.manager, managerInteractionId: asked.id })]);
    await heartbeat.drainActiveRunExecutions?.();
  });

  it("ten passes give one relaunch and one card; the manager's card is relaunched once and gives no card above", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const wake = spy();
    const seen: Array<string | null> = [];
    // Well past both delays from the first pass on: the addressee still gets its relaunch before its manager is asked,
    // and the same ten minutes after it as a card relaunched on time.
    seen.push(await pass(f, card, 60, wake));
    expect(await pass(f, card, 61, wake)).toBe("manager_not_due");
    expect(await pass(f, card, 69, wake)).toBe("manager_not_due");
    for (let index = 0; index < 9; index += 1) seen.push(await pass(f, card, 70, wake));
    expect(seen).toEqual(["relaunched", "manager_asked", ...Array(8).fill("done")]);
    const cards = await cardsOf(f);
    expect(cards).toHaveLength(2);
    const asked = cards.find(row => row.id !== card.id)!;
    expect(wakesTo(wake, f.addressee).map(request => request.idempotencyKey)).toEqual([unansweredQuestionRelaunchKey(card.id)]);
    expect(wakesTo(wake, f.manager).map(request => request.idempotencyKey)).toEqual([
      `interaction-pending:${asked.id}`, unansweredQuestionRelaunchKey(asked.id)]);
    expect(await saidOf(f, UNANSWERED_QUESTION_MANAGER_ACTION)).toHaveLength(1);
    expect((await saidOf(f, UNANSWERED_QUESTION_RELAUNCHED_ACTION)).map(details => (details as { interactionId: string }).interactionId).sort())
      .toEqual([card.id, asked.id].sort());
  });

  it("an answered card is neither relaunched nor taken to the manager", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    await db.update(issueThreadInteractions).set({ status: "answered", resolvedAt: after(card, 2) }).where(eq(issueThreadInteractions.id, card.id));
    const wake = spy();
    expect(await pass(f, card, 60, wake)).toBeNull();
    expect(await pass(f, card, 61, wake)).toBeNull();
    expect(wake).not.toHaveBeenCalled();
    expect(await cardsOf(f)).toHaveLength(1);
  });

  it("a card answered between the two delays gives no card to the manager", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    await db.update(issueThreadInteractions).set({ status: "answered", resolvedAt: after(card, 9) }).where(eq(issueThreadInteractions.id, card.id));
    expect(await pass(f, card, 15, wake)).toBeNull();
    expect(await pass(f, card, 60, wake)).toBeNull();
    expect(wakesTo(wake, f.manager)).toHaveLength(0);
    expect(await cardsOf(f)).toHaveLength(1);
    expect(await saidOf(f, UNANSWERED_QUESTION_MANAGER_ACTION)).toHaveLength(0);
  });

  it.each(["queued", "deferred_issue_execution", "claimed"])(
    "the card's first wake is still %s when the delay is over: no relaunch; once its run is over without an answer: the relaunch", async status => {
      const f = await seed();
      const card = await ask(f);
      const first = await firstWake(f, card, status);
      const wake = spy();
      expect(await pass(f, card, 6, wake)).toBe("not_read_yet");
      expect(await pass(f, card, 14, wake)).toBe("not_read_yet");
      expect(wake).not.toHaveBeenCalled();
      expect(await saidOf(f, UNANSWERED_QUESTION_RELAUNCHED_ACTION)).toHaveLength(0);
      await db.update(agentWakeupRequests).set({ status: "completed", finishedAt: after(card, 61) }).where(eq(agentWakeupRequests.id, first.id));
      await ran(f, card, "succeeded");
      expect(await pass(f, card, 62, wake)).toBe("relaunched");
      expect(wakesTo(wake, f.addressee)).toHaveLength(1);
    });

  it.each(["queued", "running", "scheduled_retry"])(
    "a run of the addressee is %s on the task: neither the relaunch nor the card to its manager before the manager's due time", async status => {
      const f = await seed();
      const card = await ask(f);
      await firstWake(f, card, "completed");
      const run = await ran(f, card, status);
      const wake = spy();
      expect(await pass(f, card, 5, wake)).toBe("not_read_yet");
      expect(await pass(f, card, 14, wake)).toBe("not_read_yet");
      expect(wake).not.toHaveBeenCalled();
      expect(await cardsOf(f)).toHaveLength(1);
      // The run ends without an answer: the addressee first, its manager only after that relaunch is spent.
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: after(card, 61) }).where(eq(heartbeatRuns.id, run.id));
      expect(await pass(f, card, 62, wake)).toBe("relaunched");
      expect(wakesTo(wake, f.manager)).toHaveLength(0);
      const deadlines: number[] = [];
      expect(await pass(f, card, 63, wake, deadlines)).toBe("manager_not_due");
      expect(deadlines).toEqual([after(card, 72).getTime()]);
      expect(await pass(f, card, 72, wake)).toBe("manager_asked");
    });

  // STUDIO-0124, bench of 1 Dec 2026: a live run of the addressee on the task held the manager back as long as it lived.
  it.each(["running", "queued"])(
    "a run of the addressee still %s on the task at the manager's due time: the manager is asked anyway, once, and its card says the run",
    async status => {
      const f = await seed();
      const card = await ask(f);
      await firstWake(f, card, "completed");
      const run = await ran(f, card, status, status === "running" ? { startedAt: after(card, 0.5) } : {});
      const wake = spy();
      const deadlines: number[] = [];
      expect(await pass(f, card, 5, wake, deadlines)).toBe("not_read_yet");
      // The manager's due time, and a look a minute later: the end of a run on another task says nothing of this one.
      expect(deadlines).toEqual([after(card, 15).getTime(), after(card, 6).getTime()]);
      expect(await pass(f, card, 15, wake)).toBe("manager_asked");
      expect(wakesTo(wake, f.manager)).toHaveLength(1);
      expect(wakesTo(wake, f.addressee)).toHaveLength(0);
      expect(await saidOf(f, UNANSWERED_QUESTION_MANAGER_ACTION)).toEqual([expect.objectContaining({ asked: true,
        addresseeBusy: expect.objectContaining({ runId: run.id, status }) })]);
      expect(await saidOf(f, UNANSWERED_QUESTION_RELAUNCHED_ACTION)).toHaveLength(0);
      const managerCard = (await cardsOf(f)).find(row => row.id !== card.id)!;
      expect(JSON.stringify(managerCard.payload)).toContain(`CTO has a run on this task (${status} since `);
      // Once: the run still lives, nothing more.
      expect(await pass(f, card, 16, wake)).toBe("not_read_yet");
      expect(await cardsOf(f)).toHaveLength(2);
      // The run ends without an answer: the relaunch it held back is sent then, and that is all.
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: after(card, 20) }).where(eq(heartbeatRuns.id, run.id));
      expect(await pass(f, card, 21, wake)).toBe("relaunched");
      expect(await pass(f, card, 40, wake)).toBe("done");
      // One card to the manager and one creation wake for it (its own relaunch, once, is the ordinary rule of any card).
      expect(wakesTo(wake, f.manager).filter(request => request.idempotencyKey === `interaction-pending:${managerCard.id}`)).toHaveLength(1);
      expect(await cardsOf(f)).toHaveLength(2);
    });

  it("a wake of the addressee for the card still waits at the manager's due time: the manager is asked anyway, and its card says the wake", async () => {
    const f = await seed();
    const card = await ask(f);
    const first = await firstWake(f, card, "deferred_issue_execution");
    const wake = spy();
    expect(await pass(f, card, 14, wake)).toBe("not_read_yet");
    expect(await pass(f, card, 15, wake)).toBe("manager_asked");
    expect(await saidOf(f, UNANSWERED_QUESTION_MANAGER_ACTION)).toEqual([expect.objectContaining({ asked: true,
      addresseeBusy: expect.objectContaining({ wakeupRequestId: first.id, status: "deferred_issue_execution" }) })]);
    const managerCard = (await cardsOf(f)).find(row => row.id !== card.id)!;
    expect(JSON.stringify(managerCard.payload)).toContain("A wake of CTO for this task has been waiting since");
  });

  // STUDIO-0131, bench of studio.39, 2 Dec 2026 (A1): while the run is running, the wake that started it is still
  // `claimed`; the manager's card cited that wake instead of the run.
  it("a run of the addressee running on the task, its wake still claimed: the manager's card cites the run, not the wake", async () => {
    const f = await seed();
    const card = await ask(f);
    const claimed = await firstWake(f, card, "claimed");
    const run = await ran(f, card, "running", { startedAt: after(card, 0.5) });
    const wake = spy();
    expect(await pass(f, card, 14, wake)).toBe("not_read_yet");
    expect(await pass(f, card, 15, wake)).toBe("manager_asked");
    const [said] = await saidOf(f, UNANSWERED_QUESTION_MANAGER_ACTION);
    expect(said).toMatchObject({ asked: true, addresseeBusy: { runId: run.id, status: "running" } });
    expect((said as Record<string, any>).addresseeBusy.wakeupRequestId).toBeUndefined();
    const managerCard = (await cardsOf(f)).find(row => row.id !== card.id)!;
    expect(JSON.stringify(managerCard.payload)).toContain("CTO has a run on this task (running since ");
    expect(JSON.stringify(managerCard.payload)).not.toContain("A wake of CTO");
    expect(claimed.status).toBe("claimed");
  });

  // STUDIO-0124, bench of 1 Dec 2026: a wake skipped by a tree hold is a finished row; nothing woke its addressee after the
  // hold was lifted.
  it("a wake of the card's addressee skipped by a tree hold is sent again once no hold covers the task, and only once", async () => {
    const f = await seed();
    const card = await ask(f);
    const [skipped] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.addressee, source: "automation",
      triggerDetail: "system", reason: "issue_tree_hold_active", status: "skipped", requestedAt: after(card, 0.1),
      payload: { issueId: f.issueId, interactionId: card.id, interactionKind: card.kind, mutation: "interaction" } }).returning();
    let held = true;
    const wake = spy();
    const at = async (minutes: number) => (await relaunchUnansweredAgentQuestions(db, { companyId: f.companyId, issueId: f.issueId,
      now: after(card, minutes), wake: wake as never, treeHoldActive: async () => held }))
      .find(outcome => outcome.interactionId === card.id)?.outcome ?? null;
    expect(await at(1)).toBe("not_due");
    expect(wake).not.toHaveBeenCalled();
    held = false;
    expect(await at(2)).toBe("wake_replayed");
    expect(wakesTo(wake, f.addressee)).toEqual([expect.objectContaining({ reason: "interaction_pending",
      idempotencyKey: unansweredQuestionReplayKey(card.id, skipped.id),
      payload: expect.objectContaining({ issueId: f.issueId, interactionId: card.id }),
      contextSnapshot: expect.objectContaining({ wakeReason: "interaction_pending", interactionId: card.id }) })]);
    expect(await saidOf(f, UNANSWERED_QUESTION_WAKE_REPLAYED_ACTION)).toEqual([expect.objectContaining({ interactionId: card.id,
      skippedWakeId: skipped.id, reason: "issue_tree_hold_active" })]);
    // The queue wrote the replayed wake: it is the card's last wake now, nothing is sent twice.
    await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.addressee, source: "automation",
      triggerDetail: "system", reason: "interaction_pending", status: "completed", requestedAt: after(card, 2),
      idempotencyKey: unansweredQuestionReplayKey(card.id, skipped.id),
      payload: { issueId: f.issueId, interactionId: card.id, interactionKind: card.kind, mutation: "interaction" } });
    expect(await at(3)).toBe("not_due");
    expect(wakesTo(wake, f.addressee)).toHaveLength(1);
  });

  it("the manager's card whose wake a tree hold skipped: the manager is woken once the hold is lifted (the bench's case 2)", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    expect(await pass(f, card, 15, wake)).toBe("manager_asked");
    const managerCard = (await cardsOf(f)).find(row => row.id !== card.id)!;
    // The queue skipped the manager's wake: a tree hold covered the task.
    const [skipped] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.manager, source: "automation",
      triggerDetail: "system", reason: "issue_tree_hold_active", status: "skipped",
      payload: { issueId: f.issueId, interactionId: managerCard.id, interactionKind: managerCard.kind, mutation: "interaction" } }).returning();
    let held = true;
    const at = async (minutes: number) => (await relaunchUnansweredAgentQuestions(db, { companyId: f.companyId, issueId: f.issueId,
      now: after(card, minutes), wake: wake as never, treeHoldActive: async () => held }))
      .find(outcome => outcome.interactionId === managerCard.id)?.outcome ?? null;
    // While held, its relaunch finds no run the first wake reached: not sent, as in studio.37.
    expect(await at(21)).toBe("relaunch_not_sent");
    held = false;
    expect(await at(22)).toBe("wake_replayed");
    expect(wakesTo(wake, f.manager).at(-1)).toMatchObject({ idempotencyKey: unansweredQuestionReplayKey(managerCard.id, skipped.id),
      payload: expect.objectContaining({ interactionId: managerCard.id }) });
  });

  it("a saved last delivery held behind a live run on the task writes that gate on its receipt", async () => {
    const f = await seed();
    await configureProcess(f);
    const card = await ask(f);
    await completedCardRuns(f, card);
    expect(await redeliver(f, card)).toMatchObject({ outcome: "saved" });
    const [saved] = await redeliveryRows(f, card);
    expect(saved.error).toBeNull();
    // The task's assignee is at work on it: its run holds the task's execution.
    const [live] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.asker, status: "running",
      startedAt: new Date(), contextSnapshot: { issueId: f.issueId } } as never).returning();
    await db.update(issues).set({ executionRunId: live.id }).where(eq(issues.id, f.issueId));
    try {
      await heartbeatService(db).resumeQueuedRuns();
      const [held] = await redeliveryRows(f, card);
      expect(held).toMatchObject({ status: QUESTION_REDELIVERY_PENDING, runId: null, error: `issue_execution_run_active:${live.id}` });
    } finally {
      await db.update(agentWakeupRequests).set({ status: "cancelled" }).where(eq(agentWakeupRequests.id, saved.id));
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, live.id));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, f.issueId));
    }
  });

  // The task's own assignee is the one asked: its last delivery meets the task's hold, then the continuation that settles it.
  async function heldAssigneeRedelivery(opts: { askedBy?: "person" } = {}) {
    const f = await seed();
    await configureProcess(f);
    await db.update(issues).set({ assigneeAgentId: f.addressee }).where(eq(issues.id, f.issueId));
    // Asked an hour ago, so the cut run below is the assignee's latest run on the task.
    const asked = await ask(f);
    const [card] = await db.update(issueThreadInteractions).set({ createdAt: after(asked, -60),
      ...(opts.askedBy ? { createdByAgentId: null, createdByUserId: `owner-${f.companyId}` } : {}) })
      .where(eq(issueThreadInteractions.id, asked.id)).returning();
    await completedCardRuns(f, card);
    expect(await redeliver(f, card)).toMatchObject({ outcome: "saved" });
    const [saved] = await redeliveryRows(f, card);
    // A person wrote on the task since: the question stays open and no longer holds the task's continuation.
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorType: "user",
      authorUserId: `owner-${f.companyId}`, body: "Go on with the rest.", createdAt: new Date(Date.now() + 1_000) });
    // The assignee's run was cut: the task is held on that run.
    const finishedAt = new Date(Date.now() - 60_000);
    const [cut] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.addressee, invocationSource: "assignment",
      issueId: f.issueId, runtimeMode: "legacy", status: "failed", errorCode: "process_lost",
      error: "Process lost -- server may have restarted; retrying once", startedAt: new Date(finishedAt.getTime() - 600_000), finishedAt,
      createdAt: new Date(finishedAt.getTime() - 660_000), responsibleUserId: `owner-${f.companyId}`,
      contextSnapshot: { issueId: f.issueId, wakeReason: "issue_assigned" },
      runnerProfileJson: { adapterDispatch: { adapterType: "process" } } } as never).returning();
    const [blocked] = await db.update(issues).set({ status: "blocked", blockedTransitionAt: finishedAt })
      .where(eq(issues.id, f.issueId)).returning();
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog",
      status: "active", ownerType: "board", returnOwnerAgentId: f.addressee, cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${cut.id}`, nextAction: "Reconcile the previous execution before continuing.", maxAttempts: 3,
      createdAt: finishedAt, evidence: { runId: cut.id, originalFailureCode: "process_lost",
        nativeFailureBlock: { runId: cut.id, statusVersion: Number(blocked!.statusVersion) } } } as never).returning();
    const heartbeat = heartbeatService(db);
    const holdNow = async () => (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold.id)))[0]!;
    // Two passes each time: the wait stays on the one receipt; no refused wake is written beside it.
    const waitsOn = async (gate: string) => {
      for (let passes = 0; passes < 2; passes += 1) {
        await heartbeat.resumeQueuedRuns();
        const rows = await redeliveryRows(f, card);
        expect(rows).toEqual([expect.objectContaining({ id: saved.id, status: QUESTION_REDELIVERY_PENDING, runId: null, error: gate })]);
        expect(await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
          eq(agentWakeupRequests.status, "skipped")))).toEqual([]);
      }
    };
    const deliveries = async () => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
      .filter(run => run.contextSnapshot?.source === QUESTION_REDELIVERY_SOURCE);
    // Passes until the question is delivered, then three more: it is delivered once, on its one receipt.
    const expectDeliveredOnce = async () => {
      const passOnce = async () => {
        await settleUnrecoverableExecutions(db);
        await deliverReconciledExecutions(db, heartbeat.wakeup);
        await heartbeat.resumeQueuedRuns();
        await heartbeat.drainActiveRunExecutions();
      };
      await vi.waitFor(async () => {
        await passOnce();
        const rows = await redeliveryRows(f, card);
        expect(rows[0]!.runId, rows[0]!.error ?? "").toBeTruthy();
      }, { timeout: 30_000, interval: 500 });
      for (let passes = 0; passes < 3; passes += 1) await passOnce();
      const [run, ...others] = await deliveries();
      expect(others).toEqual([]);
      expect(await redeliveryRows(f, card)).toEqual([expect.objectContaining({ id: saved.id, runId: run!.id })]);
      expect(run).toMatchObject({ status: "succeeded", agentId: f.addressee, contextSnapshot: { issueId: f.issueId,
        interactionId: card.id, wakeReason: "interaction_pending" } });
      return run!;
    };
    const engine = (script: string) => db.update(agents).set({ adapterConfig: { command: process.execPath,
      args: ["-e", script], cwd: process.cwd() } }).where(eq(agents.id, f.addressee));
    const continuationRun = async () => (await db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, (await holdNow()).evidence.continuationRunId as string)))[0]!;
    const close = async () => {
      await heartbeat.drainActiveRunExecutions();
      await db.update(agentWakeupRequests).set({ status: "cancelled" }).where(and(eq(agentWakeupRequests.id, saved.id),
        eq(agentWakeupRequests.status, QUESTION_REDELIVERY_PENDING)));
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
    };
    return { f, saved, heartbeat, holdNow, waitsOn, expectDeliveredOnce, engine, continuationRun, close };
  }

  it("a saved last delivery to the task's assignee waits behind its held run, then behind the recorded continuation, and is delivered after it", async () => {
    const { saved, heartbeat, holdNow, waitsOn, expectDeliveredOnce, close } = await heldAssigneeRedelivery();
    try {
      await waitsOn("execution_blocked:legacy_execution_requires_reconciliation");
      // The delivery of a question never starts the held run's continuation.
      expect(await holdNow()).toMatchObject({ status: "active" });
      await settleUnrecoverableExecutions(db);
      expect(await holdNow()).toMatchObject({ status: "resolved", evidence: { continuationDelivery: "pending" } });
      await waitsOn("issue_continuation_pending");
      await deliverReconciledExecutions(db, heartbeat.wakeup);
      const continued = await holdNow();
      expect(continued.evidence).toMatchObject({ continuationDelivery: "delivered" });
      const run = await expectDeliveredOnce();
      expect(run.wakeupRequestId).toBe(saved.id);
      expect(run.id).not.toBe(continued.evidence.continuationRunId);
    } finally { await close(); }
  }, 90_000);

  it("the continuation it waited behind fails: the last delivery waits behind the new hold and is still made, once", async () => {
    const { heartbeat, waitsOn, expectDeliveredOnce, engine, continuationRun, close } = await heldAssigneeRedelivery();
    try {
      await settleUnrecoverableExecutions(db);
      await waitsOn("issue_continuation_pending");
      await engine("process.exit(1)");
      await deliverReconciledExecutions(db, heartbeat.wakeup);
      await vi.waitFor(async () => expect((await continuationRun()).status).toBe("failed"), { timeout: 40_000, interval: 100 });
      await heartbeat.drainActiveRunExecutions();
      await engine("process.exit(0)");
      await expectDeliveredOnce();
    } finally { await close(); }
  }, 90_000);

  it("a person stops the continuation it waited behind: the last delivery waits for that person, and is made once the task goes on", async () => {
    const { f, heartbeat, waitsOn, expectDeliveredOnce, engine, continuationRun, close } = await heldAssigneeRedelivery();
    try {
      await settleUnrecoverableExecutions(db);
      await waitsOn("issue_continuation_pending");
      await engine("setTimeout(() => {}, 60000)");
      await deliverReconciledExecutions(db, heartbeat.wakeup);
      await vi.waitFor(async () => expect((await continuationRun()).processPid).toBeTruthy(), { timeout: 15_000, interval: 100 });
      await engine("process.exit(0)");
      const person = `owner-${f.companyId}`;
      await heartbeat.cancelRun((await continuationRun()).id, "Cancelled by a board operator", {
        resultJson: { cancelledByActorType: "user", cancelledByUserId: person } });
      expect((await continuationRun()).status).toBe("cancelled");
      // Their Stop is not undone: the question stays saved, on its one receipt.
      await heartbeat.drainActiveRunExecutions();
      await settleUnrecoverableExecutions(db);
      await deliverReconciledExecutions(db, heartbeat.wakeup);
      await waitsOn("execution_blocked:legacy_execution_requires_reconciliation");
      // That person says the stopped run did nothing to repeat, and lets the task go on.
      const stopped = await continuationRun();
      const [stop] = await db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.sourceIssueId, f.issueId),
        sql`${issueRecoveryActions.evidence}->>'runId' = ${stopped.id}`));
      await markExecutionReconciliation(db, stop!, { runId: stopped.id, providerStopped: true, actionOutcome: "not_performed",
        outcomeEvidence: "The stopped run only waited." }, person);
      await db.update(issueRecoveryActions).set({ status: "resolved", outcome: "restored", resolvedAt: new Date() })
        .where(eq(issueRecoveryActions.id, stop!.id));
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
      await expectDeliveredOnce();
    } finally { await close(); }
  }, 90_000);

  it("the task goes to another role while the continuation is pending: the continuation is dropped and the last delivery is made, once", async () => {
    const { f, heartbeat, holdNow, waitsOn, expectDeliveredOnce, close } = await heldAssigneeRedelivery();
    try {
      await settleUnrecoverableExecutions(db);
      await waitsOn("issue_continuation_pending");
      await db.update(issues).set({ assigneeAgentId: f.asker }).where(eq(issues.id, f.issueId));
      await deliverReconciledExecutions(db, heartbeat.wakeup);
      expect((await holdNow()).evidence).toMatchObject({ continuationDelivery: "invalidated" });
      await expectDeliveredOnce();
    } finally { await close(); }
  }, 90_000);

  it("a person asked the question: its last delivery and the pending continuation are each made, once", async () => {
    const { f, holdNow, expectDeliveredOnce, close } = await heldAssigneeRedelivery({ askedBy: "person" });
    try {
      await settleUnrecoverableExecutions(db);
      await expectDeliveredOnce();
      const { evidence } = await holdNow();
      expect(evidence).toMatchObject({ continuationDelivery: "delivered" });
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
        .filter(run => run.contextSnapshot?.recoveryActionId)).toHaveLength(1);
    } finally { await close(); }
  }, 90_000);

  it.each([
    { label: "its run was refused or failed", prepare: async (f: Fixture, card: Card) => { await firstWake(f, card, "completed");
      await ran(f, card, "failed", { errorCode: "router_ticket_not_assigned_to_agent" }); } },
    { label: "it was refused before any run", prepare: async (f: Fixture, card: Card) => { await firstWake(f, card, "skipped"); } },
  ])("the card's first wake reached no successful run ($label): no relaunch, the manager after the second delay, and the task says why",
    async ({ prepare }) => {
      const f = await seed();
      const card = await ask(f);
      await prepare(f, card);
      const wake = spy();
      expect(await pass(f, card, 5, wake)).toBe("relaunch_not_sent");
      expect(wake).not.toHaveBeenCalled();
      expect(await saidOf(f, UNANSWERED_QUESTION_RELAUNCHED_ACTION)).toEqual([expect.objectContaining({ interactionId: card.id, sent: false,
        reason: "first_wake_reached_no_successful_run" })]);
      expect(await pass(f, card, 14, wake)).toBe("manager_not_due");
      expect(await pass(f, card, 15, wake)).toBe("manager_asked");
      expect(wakesTo(wake, f.addressee)).toHaveLength(0);
      expect(wakesTo(wake, f.manager)).toHaveLength(1);
    });

  it("a card whose first wake was lost is relaunched: the relaunch is its first wake", async () => {
    const f = await seed();
    const card = await ask(f);
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    expect(wakesTo(wake, f.addressee)).toHaveLength(1);
  });

  it("a card that already waited a day is left alone: nothing is relaunched in bulk when the piece is put in service", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const wake = spy();
    expect(await pass(f, card, 24 * 60 + 1, wake)).toBeNull();
    expect(wake).not.toHaveBeenCalled();
    expect(await cardsOf(f)).toHaveLength(1);
    expect(await pass(f, card, 24 * 60, wake)).toBe("relaunched");
  });

  // The reviewer's case (lot 26): the card's wake was delivered on a task of the addressee itself.
  it("a card whose wake went to the addressee's own task: its run there counts, and the relaunch goes there too", async () => {
    const f = await seed();
    const own = await ownTaskOfAddressee(f);
    const card = await ask(f);
    await firstWake(f, card, "completed", own);
    const run = await ran(f, card, "running", {}, own);
    const wake = spy();
    // The addressee is at work for this card, on its own task: nothing is said, nobody is asked.
    expect(await pass(f, card, 5, wake)).toBe("not_read_yet");
    expect(await pass(f, card, 14, wake)).toBe("not_read_yet");
    expect(wake).not.toHaveBeenCalled();
    expect(await saidOf(f, UNANSWERED_QUESTION_RELAUNCHED_ACTION)).toHaveLength(0);
    expect(await cardsOf(f)).toHaveLength(1);
    // Its run ended without an answer: it read, so it is relaunched, where the first wake went.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: after(card, 61) }).where(eq(heartbeatRuns.id, run.id));
    expect(await pass(f, card, 62, wake)).toBe("relaunched");
    expect(wakesTo(wake, f.addressee)).toEqual([expect.objectContaining({
      idempotencyKey: unansweredQuestionRelaunchKey(card.id), reason: UNANSWERED_QUESTION_RELAUNCH_REASON,
      payload: expect.objectContaining({ issueId: own, interactionId: card.id, interactionIssueId: f.issueId }),
      contextSnapshot: expect.objectContaining({ issueId: own, taskId: own, interactionId: card.id, interactionIssueId: f.issueId,
        wakeReason: "interaction_pending" }) })]);
    expect(await saidOf(f, UNANSWERED_QUESTION_RELAUNCHED_ACTION)).toEqual([expect.objectContaining({ interactionId: card.id, sent: true, wakeIssueId: own })]);
    // The card was old when it was relaunched: the manager is asked no sooner after the relaunch than a card relaunched
    // on time would have had (the second delay less the first), not at the next pass.
    const deadlines: number[] = [];
    expect(await pass(f, card, 71, wake, deadlines)).toBe("manager_not_due");
    expect(deadlines).toEqual([after(card, 72).getTime()]);
    expect(await cardsOf(f)).toHaveLength(1);
    expect(await pass(f, card, 72, wake)).toBe("manager_asked");
  });

  // The two pieces together (STUDIO-0087 delivers a card's wake on a task of the addressee): the first wake is written
  // with the route's own helper, and the relaunch goes through the real queue.
  it("the same through the real queue: the relaunch of such a card starts a run of the addressee on its own task, for the card", async () => {
    const f = await seed();
    const own = await ownTaskOfAddressee(f);
    const card = await ask(f);
    const target = addresseeWakeTarget(f.issueId, own);
    expect(target).toEqual({ issueId: own, context: { interactionIssueId: f.issueId } });
    await firstWake(f, card, "completed", target.issueId);
    await ran(f, card, "succeeded", {}, target.issueId);
    const heartbeat = heartbeatService(db);
    const wake = vi.fn((agentId: string, request: Parameters<typeof heartbeat.wakeup>[1]) => heartbeat.wakeup(agentId, request));
    expect(await pass(f, card, 5, wake as never)).toBe("relaunched");
    await new Promise(resolve => setTimeout(resolve, 500));
    const relaunches = (await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
      eq(agentWakeupRequests.agentId, f.addressee)))).filter(row => row.idempotencyKey === unansweredQuestionRelaunchKey(card.id));
    expect(relaunches).toHaveLength(1);
    expect(relaunches[0].reason).toBe(UNANSWERED_QUESTION_RELAUNCH_REASON);
    expect(relaunches[0].payload).toMatchObject({ issueId: own, mutation: "interaction", interactionId: card.id, interactionIssueId: f.issueId });
    expect(relaunches[0].status).not.toBe("skipped");
    expect({ error: relaunches[0].error ?? "" }).not.toMatchObject({ error: expect.stringContaining("assignee changed") });
    // The run the relaunch started is on the addressee's own task, and names the card and the card's task.
    const started = (await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.companyId),
      eq(heartbeatRuns.agentId, f.addressee)))).filter(run => run.wakeupRequestId === relaunches[0].id);
    expect(started).toHaveLength(1);
    expect(started[0].contextSnapshot).toMatchObject({ issueId: own, interactionId: card.id, interactionIssueId: f.issueId,
      wakeReason: "interaction_pending" });
    // It is the run the other piece recognises as a card's wake on the addressee's own task.
    expect(await readOwnIssueInteractionWake(db, { companyId: f.companyId, issueId: own, agentId: f.addressee,
      contextSnapshot: started[0].contextSnapshot as Record<string, unknown> })).toMatchObject({ interactionId: card.id, cardIssueId: f.issueId });
    await heartbeat.drainActiveRunExecutions?.();
  });

  it.each(["queued", "deferred_issue_execution", "claimed"])(
    "a card whose wake, on the addressee's own task, is still %s: not read yet, no relaunch and no card to the manager before its due time", async status => {
      const f = await seed();
      const own = await ownTaskOfAddressee(f);
      const card = await ask(f);
      const first = await firstWake(f, card, status, own);
      const wake = spy();
      expect(await pass(f, card, 6, wake)).toBe("not_read_yet");
      expect(await pass(f, card, 14, wake)).toBe("not_read_yet");
      expect(wake).not.toHaveBeenCalled();
      expect(await saidOf(f, UNANSWERED_QUESTION_RELAUNCHED_ACTION)).toHaveLength(0);
      expect(await cardsOf(f)).toHaveLength(1);
      await db.update(agentWakeupRequests).set({ status: "completed", finishedAt: after(card, 61) }).where(eq(agentWakeupRequests.id, first.id));
      await ran(f, card, "succeeded", {}, own);
      expect(await pass(f, card, 62, wake)).toBe("relaunched");
      expect(wakesTo(wake, f.addressee)[0].payload).toMatchObject({ issueId: own, interactionId: card.id, interactionIssueId: f.issueId });
    });

  it("a card whose wake went to a task the addressee no longer holds: the relaunch goes to the card's task", async () => {
    const f = await seed();
    const own = await ownTaskOfAddressee(f);
    const card = await ask(f);
    await firstWake(f, card, "completed", own);
    await ran(f, card, "succeeded", {}, own);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, own));
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    expect(wakesTo(wake, f.addressee)[0].payload).toMatchObject({ issueId: f.issueId, interactionId: card.id });
    expect(wakesTo(wake, f.addressee)[0].payload).not.toHaveProperty("interactionIssueId");
  });

  it("switched off, the server still withdraws the card it wrote once the question no longer waits", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    expect(await pass(f, card, 15, wake)).toBe("manager_asked");
    const asked = (await cardsOf(f)).find(row => row.idempotencyKey === unansweredQuestionManagerKey(card.id))!;
    await db.update(companies).set({ interactionResolverGovernance: { unansweredAgentQuestion: { enabled: false } } as never })
      .where(eq(companies.id, f.companyId));
    const calls = wake.mock.calls.length;
    // Off: the manager's card is not relaunched, and stays while its question waits.
    expect(await relaunchUnansweredAgentQuestions(db, { companyId: f.companyId, issueId: f.issueId, now: after(card, 60), wake: wake as never })).toEqual([]);
    await db.update(issueThreadInteractions).set({ status: "answered", resolvedAt: after(card, 61) }).where(eq(issueThreadInteractions.id, card.id));
    expect(await relaunchUnansweredAgentQuestions(db, { companyId: f.companyId, issueId: f.issueId, now: after(card, 62), wake: wake as never }))
      .toEqual([{ interactionId: asked.id, outcome: "withdrawn" }]);
    expect((await cardsOf(f)).find(row => row.id === asked.id)).toMatchObject({ status: "cancelled" });
    expect(wake.mock.calls.length).toBe(calls);
  });

  it("cards that waited more than a day do not take the places of the day's cards", async () => {
    const f = await seed();
    const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
    await db.insert(issueThreadInteractions).values(Array.from({ length: 20 }, (_, index) => ({ id: randomUUID(), companyId: f.companyId,
      issueId: f.issueId, kind: "ask_user_questions", status: "pending", addresseeAgentId: f.addressee, createdByAgentId: f.asker,
      title: `Old question ${index}`, createdAt: new Date(old.getTime() + index), payload: { version: 1, questions: [] } as never })));
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    expect(wakesTo(wake, f.addressee)).toHaveLength(1);
  });

  it("the budget of the task's project is asked, not only the task's", async () => {
    const f = await seed();
    const [project] = await db.insert(projects).values({ companyId: f.companyId, name: "The game" }).returning();
    await db.update(issues).set({ projectId: project.id }).where(eq(issues.id, f.issueId));
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const blocked = vi.fn().mockResolvedValue(false);
    const wake = spy();
    await relaunchUnansweredAgentQuestions(db, { companyId: f.companyId, issueId: f.issueId, now: after(card, 5), wake: wake as never,
      invocationBlocked: blocked });
    expect(blocked).toHaveBeenCalledWith(f.addressee, f.issueId, project.id);
    expect(wakesTo(wake, f.addressee)).toHaveLength(1);
    // A stop of that project's budget holds the addressee as a stop of its own does.
    const g = await seed();
    const [held] = await db.insert(projects).values({ companyId: g.companyId, name: "The game" }).returning();
    await db.update(issues).set({ projectId: held.id }).where(eq(issues.id, g.issueId));
    const heldCard = await ask(g);
    await readAndDidNotAnswer(g, heldCard);
    const heldWake = spy();
    expect((await relaunchUnansweredAgentQuestions(db, { companyId: g.companyId, issueId: g.issueId, now: after(heldCard, 5), wake: heldWake as never,
      invocationBlocked: async (_agentId, _issueId, projectId) => projectId === held.id }))[0]).toMatchObject({ outcome: "addressee_held" });
    expect(heldWake).not.toHaveBeenCalled();
  });

  it("a card addressed to a person is left alone", async () => {
    const f = await seed();
    const id = randomUUID();
    await db.insert(issueThreadInteractions).values({ id, companyId: f.companyId, issueId: f.issueId, kind: "ask_user_questions",
      status: "pending", addresseeUserId: "board", createdByAgentId: f.asker, title: "For the owner",
      createdAt: new Date(Date.now() - 24 * 60 * 60_000), payload: { version: 1, questions: [] } as never });
    const wake = spy();
    expect(await relaunchUnansweredAgentQuestions(db, { companyId: f.companyId, issueId: f.issueId, wake: wake as never })).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
    expect(await cardsOf(f)).toHaveLength(1);
  });

  // The recovery queues of the official release look at a task when something changed on it or at the deadline given
  // back, no longer every 30 s: a step still to come must always give one back.
  it("gives back the manager's due time after the relaunch, on time or late, sent or not", async () => {
    for (const [minutes, read, outcome, due] of [
      [5, true, "relaunched", 15], [62, true, "relaunched", 72], [5, false, "relaunch_not_sent", 15], [62, false, "relaunch_not_sent", 72],
    ] as const) {
      const f = await seed();
      const card = await ask(f);
      if (read) await readAndDidNotAnswer(f, card); else await firstWake(f, card, "skipped");
      const deadlines: number[] = [];
      expect(await pass(f, card, minutes, spy(), deadlines)).toBe(outcome);
      expect(deadlines).toEqual([after(card, due).getTime()]);
      // The deadline is the pass that asks the manager.
      expect(await pass(f, card, due, spy())).toBe("manager_asked");
    }
  });

  it("looks again a minute later while the addressee is held, or has not read yet", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.addressee));
    const paused: number[] = [], budget: number[] = [], waiting: number[] = [], managerAsked: number[] = [];
    expect(await pass(f, card, 20, spy(), paused)).toBe("addressee_held");
    expect(paused).toEqual([after(card, 21).getTime()]);
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.addressee));
    await relaunchUnansweredAgentQuestions(db, { companyId: f.companyId, issueId: f.issueId, now: after(card, 30), wake: spy() as never,
      invocationBlocked: async () => true, onDeferredDeadline: at => { budget.push(at); } });
    expect(budget).toEqual([after(card, 31).getTime()]);
    // A run of the addressee for the card, on a task of its own: its end sends no notice for the card's task.
    const other = await seed();
    const elsewhere = await ask(other);
    const own = await ownTaskOfAddressee(other);
    await firstWake(other, elsewhere, "completed", own);
    await ran(other, elsewhere, "running", { startedAt: after(elsewhere, 0.5) }, own);
    expect(await pass(other, elsewhere, 14.5, spy(), waiting)).toBe("not_read_yet");
    expect(waiting).toEqual([after(elsewhere, 15).getTime(), after(elsewhere, 15.5).getTime()]);
    // The manager asked over that run: the relaunch it holds back is still to come.
    expect(await pass(other, elsewhere, 15, spy(), managerAsked)).toBe("manager_asked");
    expect(managerAsked).toEqual([after(elsewhere, 16).getTime()]);
  });

  it("a paused addressee is left as it is, and is relaunched once it works again", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.addressee));
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("addressee_held");
    expect(await pass(f, card, 60, wake)).toBe("addressee_held");
    expect(wake).not.toHaveBeenCalled();
    expect(await cardsOf(f)).toHaveLength(1);
    expect(await saidOf(f, UNANSWERED_QUESTION_RELAUNCHED_ACTION)).toHaveLength(0);
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.addressee));
    expect(await pass(f, card, 61, wake)).toBe("relaunched");
  });

  it("an addressee stopped by its budget is left as it is", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const wake = spy();
    const outcomes = await relaunchUnansweredAgentQuestions(db, { companyId: f.companyId, issueId: f.issueId, now: after(card, 60),
      wake: wake as never, invocationBlocked: async agentId => agentId === f.addressee });
    expect(outcomes).toEqual([{ interactionId: card.id, outcome: "addressee_held" }]);
    expect(wake).not.toHaveBeenCalled();
  });

  it("a manager that cannot be addressed is given no card: said once on the task", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    await db.update(agents).set({ status: "pending_approval" }).where(eq(agents.id, f.manager));
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    expect(await pass(f, card, 15, wake)).toBe("manager_not_asked");
    expect(await pass(f, card, 16, wake)).toBe("done");
    expect(wakesTo(wake, f.manager)).toHaveLength(0);
    expect(await cardsOf(f)).toHaveLength(1);
    expect(await saidOf(f, UNANSWERED_QUESTION_MANAGER_ACTION)).toEqual([expect.objectContaining({ interactionId: card.id, asked: false,
      reason: "manager_not_addressable" })]);
  });

  it("an addressee without a manager: the relaunch, then nothing more, said once", async () => {
    const f = await seed({ manager: false });
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    expect(await pass(f, card, 15, wake)).toBe("manager_not_asked");
    expect(await pass(f, card, 16, wake)).toBe("done");
    expect(await pass(f, card, 600, wake)).toBe("done");
    expect(wake).toHaveBeenCalledTimes(1);
    expect(await cardsOf(f)).toHaveLength(1);
    expect(await saidOf(f, UNANSWERED_QUESTION_MANAGER_ACTION)).toEqual([expect.objectContaining({ interactionId: card.id, asked: false, reason: "no_manager" })]);
  });

  it("the delays are the company's, and the company can switch the piece off", async () => {
    const f = await seed({ governance: { unansweredAgentQuestion: { relaunchAfterMinutes: 30, managerAfterMinutes: 120 } } });
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const wake = spy();
    expect(await pass(f, card, 29, wake)).toBe("not_due");
    expect(await pass(f, card, 30, wake)).toBe("relaunched");
    expect(await pass(f, card, 119, wake)).toBe("manager_not_due");
    expect(await pass(f, card, 120, wake)).toBe("manager_asked");

    const off = await seed({ governance: { unansweredAgentQuestion: { enabled: false } } });
    const quiet = await ask(off);
    await readAndDidNotAnswer(off, quiet);
    const none = spy();
    expect(await pass(off, quiet, 600, none)).toBeNull();
    expect(none).not.toHaveBeenCalled();

    expect(readUnansweredQuestionSettings({})).toEqual({ relaunchAfterMs: 5 * 60_000, managerAfterMs: 15 * 60_000 });
    // The manager is never asked before the addressee's relaunch is due.
    expect(readUnansweredQuestionSettings({ unansweredAgentQuestion: { relaunchAfterMinutes: 20, managerAfterMinutes: 10 } }))
      .toEqual({ relaunchAfterMs: 20 * 60_000, managerAfterMs: 20 * 60_000 });
    // The company's update route takes the setting, and nothing else under that key.
    expect(updateCompanySchema.safeParse({ interactionResolverGovernance: { unansweredAgentQuestion: { enabled: true,
      relaunchAfterMinutes: 5, managerAfterMinutes: 15 } } }).success).toBe(true);
    expect(updateCompanySchema.safeParse({ interactionResolverGovernance: { unansweredAgentQuestion: { relaunchAfterMinutes: 0 } } }).success).toBe(false);
    expect(updateCompanySchema.safeParse({ interactionResolverGovernance: { unansweredAgentQuestion: { other: 1 } } }).success).toBe(false);
  });

  it("the question is answered while the manager's card still waits: the server withdraws its own card, and only that one", async () => {
    const f = await seed();
    const card = await ask(f);
    await readAndDidNotAnswer(f, card);
    const other = await ask(f);
    const wake = spy();
    expect(await pass(f, card, 5, wake)).toBe("relaunched");
    expect(await pass(f, card, 15, wake)).toBe("manager_asked");
    const asked = (await cardsOf(f)).find(row => row.idempotencyKey === unansweredQuestionManagerKey(card.id))!;
    // While the question waits, the manager's card stays.
    await pass(f, card, 16, wake);
    expect((await cardsOf(f)).find(row => row.id === asked.id)).toMatchObject({ status: "pending" });
    await db.update(issueThreadInteractions).set({ status: "answered", resolvedAt: after(card, 17) }).where(eq(issueThreadInteractions.id, card.id));
    const outcomes = await relaunchUnansweredAgentQuestions(db, { companyId: f.companyId, issueId: f.issueId, now: after(card, 18), wake: wake as never });
    expect(outcomes).toContainEqual({ interactionId: asked.id, outcome: "withdrawn" });
    const cards = await cardsOf(f);
    expect(cards.find(row => row.id === asked.id)).toMatchObject({ status: "cancelled", resolvedByAgentId: null, resolvedByUserId: null });
    expect(cards.find(row => row.id === card.id)).toMatchObject({ status: "answered" });
    // Another role's pending card on the same task is not touched.
    expect(cards.find(row => row.id === other.id)).toMatchObject({ status: "pending", result: null });
  });
});
