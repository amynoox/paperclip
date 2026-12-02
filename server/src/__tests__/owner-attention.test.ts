import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, issueComments, issueRelations, issueThreadInteractions, issues,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { createIssueThreadInteractionSchema, interactionResolverGovernanceSchema } from "@paperclipai/shared";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import {
  OWNER_ATTENTION_ACTION, OWNER_ATTENTION_WAKE_REASON, OWNER_CARD_ROUTING_ACTION, ownerAttentionBlockerKey, ownerAttentionCardKey,
  readOwnerAttentionSettings, reviewOwnerAttention,
} from "../services/recovery/owner-attention.js";

// STUDIO-0128: production, 29 Nov - 1 Dec 2026. Roles waited for a technical gesture of the owner through a card or a
// task addressed to him, and nothing re-addressed it: TR-4174 and TR-4240, `todo` tasks created by roles and assigned
// to the owner, each blocking another role's task, stayed one to two days.
describe("the company setting and the card's nature", () => {
  it("lives in interactionResolverGovernance.ownerAttention; on by default, switched off by enabled: false", () => {
    expect(interactionResolverGovernanceSchema.parse({ ownerAttention: { technicalGestureAgentId: randomUUID(),
      unansweredCardAfterMinutes: 30, personBlockerAfterMinutes: 120 } })).toBeTruthy();
    expect(interactionResolverGovernanceSchema.safeParse({ ownerAttention: { other: 1 } }).success).toBe(false);
    expect(interactionResolverGovernanceSchema.safeParse({ ownerAttention: { technicalGestureAgentId: "Infra Manager" } }).success).toBe(false);
    expect(readOwnerAttentionSettings({})).toEqual({ technicalGestureAgentId: null, cardAfterMs: 60 * 60_000, blockerAfterMs: 60 * 60_000 });
    expect(readOwnerAttentionSettings({ ownerAttention: { enabled: false } })).toBeNull();
  });

  it("is a field of the card's payload: decision or technical_gesture; any other value is refused, never dropped", () => {
    const card = (nature?: unknown) => ({ kind: "request_confirmation", addresseeUserId: "owner",
      payload: { version: 1, prompt: "Open the pull request.", ...(nature === undefined ? {} : { nature }) } });
    const parsed = createIssueThreadInteractionSchema.parse(card("technical_gesture"));
    expect(parsed.kind === "request_confirmation" && parsed.payload.nature).toBe("technical_gesture");
    expect(createIssueThreadInteractionSchema.safeParse(card("decision")).success).toBe(true);
    expect(createIssueThreadInteractionSchema.safeParse(card()).success).toBe(true);
    expect(createIssueThreadInteractionSchema.safeParse(card("gesture")).success).toBe(false);
    const question = createIssueThreadInteractionSchema.parse({ kind: "ask_user_questions", payload: { version: 1, nature: "decision",
      questions: [{ id: "q", prompt: "Which build?", selectionMode: "single", options: [{ id: "a", label: "A" }] }] } });
    expect(question.kind === "ask_user_questions" && question.payload.nature).toBe("decision");
  });
});

describe("what waits on the owner is routed or wakes the CEO", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("owner-attention-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  type Fixture = Awaited<ReturnType<typeof seed>>;
  async function seed(ownerAttention?: (ids: { infra: string }) => Record<string, unknown>) {
    const companyId = randomUUID(), ceo = randomUUID(), infra = randomUUID(), asker = randomUUID(), issueId = randomUUID();
    const owner = `owner-${companyId}`;
    const prefix = `O${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(authUsers).values({ id: owner, name: "Amyne", email: `${owner}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Studio", issuePrefix: prefix, defaultResponsibleUserId: owner,
      interactionResolverGovernance: (ownerAttention ? { ownerAttention: ownerAttention({ infra }) } : {}) as never });
    await db.insert(companyMemberships).values({ companyId, principalId: owner, principalType: "user", status: "active", membershipRole: "owner" });
    const awake = { heartbeat: { wakeOnDemand: true } };
    await db.insert(agents).values([
      { id: ceo, companyId, name: "CEO", role: "ceo", adapterType: "process", status: "idle", permissions: {}, runtimeConfig: awake },
      { id: infra, companyId, name: "Infra Manager", role: "engineer", adapterType: "process", status: "idle", permissions: {},
        runtimeConfig: awake, reportsTo: ceo },
      { id: asker, companyId, name: "Dev Unity", role: "engineer", adapterType: "process", status: "idle", permissions: {},
        runtimeConfig: awake, reportsTo: ceo },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, identifier: `${prefix}-4032`, title: "Deliver the question fix",
      status: "in_progress", assigneeAgentId: asker });
    return { companyId, ceo, infra, asker, owner, issueId, prefix };
  }
  const withGestureRole = ({ infra }: { infra: string }) => ({ technicalGestureAgentId: infra });

  const card = (f: Fixture, nature?: string, extra: Record<string, unknown> = {}) => ({
    kind: "request_confirmation" as const, addresseeUserId: f.owner, idempotencyKey: `card/${randomUUID()}`,
    payload: { version: 1 as const, prompt: "Open the review request of the question-delivery fix.", ...(nature ? { nature } : {}) },
    ...extra,
  });
  const ask = (f: Fixture, body: unknown) => issueThreadInteractionService(db)
    .createFromRole({ id: f.issueId, companyId: f.companyId }, body as never, { agentId: f.asker });
  const spy = () => vi.fn().mockResolvedValue({ id: randomUUID(), wakeupRequestId: randomUUID() });
  const after = (at: Date | string, minutes: number) => new Date(new Date(at).getTime() + minutes * 60_000);
  const pass = (f: Fixture, wake: ReturnType<typeof spy>, now: Date) =>
    reviewOwnerAttention(db, { wake: wake as never }, { companyId: f.companyId, now });
  const ceoWakes = (f: Fixture, wake: ReturnType<typeof spy>) => wake.mock.calls.filter(call => call[0] === f.ceo).map(call => call[1]);
  const pendingFor = async (f: Fixture) => (await db.select().from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, f.companyId), eq(issueThreadInteractions.status, "pending"))));
  const noticesOn = async (issueId: string) => (await db.select().from(issueComments).where(eq(issueComments.issueId, issueId)))
    .filter(comment => comment.authorType === "system");
  const routingRows = async (f: Fixture) => (await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
    eq(activityLog.action, OWNER_CARD_ROUTING_ACTION)))).map(row => row.details as Record<string, unknown>);
  const ceoRows = async (f: Fixture) => (await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
    eq(activityLog.action, OWNER_ATTENTION_ACTION)))).map(row => row.details as Record<string, unknown>);

  // A. Routing at creation.
  it("a technical-gesture card to the owner is written for the technical-gesture role: the owner never has it, the task says why", async () => {
    const f = await seed(withGestureRole);
    const written = await ask(f, card(f, "technical_gesture"));
    expect(written).toMatchObject({ addresseeAgentId: f.infra, addresseeUserId: null, status: "pending" });
    expect(written.payload).toMatchObject({ nature: "technical_gesture" });
    const pending = await pendingFor(f);
    expect(pending.filter(row => row.addresseeUserId === f.owner)).toEqual([]);
    expect(pending.map(row => row.addresseeAgentId)).toEqual([f.infra]);
    const notices = await noticesOn(f.issueId);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain("Infra Manager, the company's role for technical gestures");
    expect(await routingRows(f)).toEqual([expect.objectContaining({ interactionId: written.id, outcome: "routed", routedToAgentId: f.infra })]);
    // The routed card is a card to a role: the CEO review of cards to people does not take it.
    const wake = spy();
    await pass(f, wake, after(written.createdAt, 24 * 60));
    expect(ceoWakes(f, wake)).toEqual([]);
    // The same request again (a retry with the same key) is the same card, and the task is not told twice.
    const again = await issueThreadInteractionService(db).createFromRole({ id: f.issueId, companyId: f.companyId },
      { ...card(f, "technical_gesture"), idempotencyKey: written.idempotencyKey } as never, { agentId: f.asker });
    expect(again.id).toBe(written.id);
    expect(await noticesOn(f.issueId)).toHaveLength(1);
  });

  it("a decision card stays with the owner, with no notice and no CEO before the delay", async () => {
    const f = await seed(withGestureRole);
    const written = await ask(f, card(f, "decision"));
    expect(written).toMatchObject({ addresseeUserId: f.owner, addresseeAgentId: null });
    expect(await noticesOn(f.issueId)).toEqual([]);
    const wake = spy();
    await pass(f, wake, after(written.createdAt, 59));
    expect(ceoWakes(f, wake)).toEqual([]);
  });

  it("a card without nature stays with the owner, is marked on the task, and wakes the CEO at once, once", async () => {
    const f = await seed(withGestureRole);
    const written = await ask(f, card(f));
    expect(written).toMatchObject({ addresseeUserId: f.owner, addresseeAgentId: null, status: "pending" });
    const notices = await noticesOn(f.issueId);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain("without saying whether it is a decision for the owner or a technical gesture");
    expect(await routingRows(f)).toEqual([expect.objectContaining({ interactionId: written.id, outcome: "nature_missing" })]);
    const wake = spy();
    await pass(f, wake, after(written.createdAt, 0.1));
    const woken = ceoWakes(f, wake);
    expect(woken).toHaveLength(1);
    expect(woken[0]).toMatchObject({ reason: OWNER_ATTENTION_WAKE_REASON, idempotencyKey: ownerAttentionCardKey(written.id),
      payload: { issueId: f.issueId, commentId: notices[0]!.id }, contextSnapshot: { wakeReason: "issue_commented", commentId: notices[0]!.id } });
    // The mark is the CEO's notice: nothing more is written, and the CEO is not woken again.
    await pass(f, wake, after(written.createdAt, 90));
    expect(ceoWakes(f, wake)).toHaveLength(1);
    expect(await noticesOn(f.issueId)).toHaveLength(1);
    // The card itself is untouched: still the owner's, still waiting.
    expect((await pendingFor(f)).map(row => row.id)).toEqual([written.id]);
  });

  it("with no technical-gesture role set, a gesture card stays with the owner, and the task says so once", async () => {
    const f = await seed(() => ({}));
    const first = await ask(f, card(f, "technical_gesture"));
    const second = await ask(f, card(f, "technical_gesture"));
    expect([first.addresseeUserId, second.addresseeUserId]).toEqual([f.owner, f.owner]);
    const notices = await noticesOn(f.issueId);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain("the company names no role for technical gestures");
    expect((await routingRows(f)).map(row => [row.outcome, row.reason]))
      .toEqual([["not_routed", "no_technical_gesture_role"], ["not_routed", "no_technical_gesture_role"]]);
  });

  it("a nature outside the two is refused at creation; a company that switched the piece off routes and marks nothing", async () => {
    const f = await seed(withGestureRole);
    await expect(ask(f, card(f, "gesture"))).rejects.toThrow();
    const off = await seed(ids => ({ ...withGestureRole(ids), enabled: false }));
    const written = await ask(off, card(off, "technical_gesture"));
    expect(written).toMatchObject({ addresseeUserId: off.owner, addresseeAgentId: null });
    expect(await noticesOn(off.issueId)).toEqual([]);
    const wake = spy();
    await pass(off, wake, after(written.createdAt, 24 * 60));
    expect(ceoWakes(off, wake)).toEqual([]);
  });

  // B. A task held by a person in front of a role's task.
  async function heldBlocker(f: Fixture, values: Partial<typeof issues.$inferInsert>) {
    const id = randomUUID();
    const [row] = await db.insert(issues).values({ id, companyId: f.companyId, identifier: `${f.prefix}-4240`,
      title: "Open the review request of the question-delivery fix", status: "todo", ...values }).returning();
    await db.insert(issueRelations).values({ companyId: f.companyId, issueId: id, relatedIssueId: f.issueId, type: "blocks" });
    return row!;
  }

  it("TR-4240's shape: a todo task a role made for the owner, blocking a task in progress, wakes the CEO once", async () => {
    const f = await seed(withGestureRole);
    const blocker = await heldBlocker(f, { createdByAgentId: f.asker, assigneeUserId: f.owner });
    const wake = spy();
    await pass(f, wake, after(blocker.createdAt, 61));
    const woken = ceoWakes(f, wake);
    expect(woken).toHaveLength(1);
    expect(woken[0]).toMatchObject({ idempotencyKey: ownerAttentionBlockerKey(blocker), payload: { issueId: f.issueId } });
    const notices = await noticesOn(f.issueId);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain(`${f.prefix}-4240 "Open the review request of the question-delivery fix" is \`todo\`, held by Amyne`);
    expect(notices[0]!.body).toContain(`blocks ${f.prefix}-4032`);
    expect(notices[0]!.body).toContain("Dev Unity created it and gave it to a person without a card stating its nature");
    expect((await ceoRows(f)).filter(row => row.outcome === "woken")).toEqual([
      expect.objectContaining({ scope: "blocker", blockerIssueId: blocker.id, roleMadeForPerson: true }),
    ]);
    // Not twice for the same state.
    await pass(f, wake, after(blocker.createdAt, 300));
    expect(ceoWakes(f, wake)).toHaveLength(1);
    expect(await noticesOn(f.issueId)).toHaveLength(1);
  });

  it("a task the owner holds himself blocks a role: the CEO only after the delay", async () => {
    const f = await seed(withGestureRole);
    const blocker = await heldBlocker(f, { assigneeUserId: f.owner, status: "in_progress" });
    const wake = spy();
    await pass(f, wake, after(blocker.createdAt, 59));
    expect(ceoWakes(f, wake)).toEqual([]);
    await pass(f, wake, after(blocker.createdAt, 61));
    expect(ceoWakes(f, wake)).toHaveLength(1);
  });

  it("a todo task with no assignee at all blocking a role's task wakes the CEO once after the delay", async () => {
    const f = await seed(withGestureRole);
    const blocker = await heldBlocker(f, { createdByAgentId: f.asker });
    const wake = spy();
    await pass(f, wake, after(blocker.createdAt, 30));
    expect(ceoWakes(f, wake)).toEqual([]);
    await pass(f, wake, after(blocker.createdAt, 61));
    await pass(f, wake, after(blocker.createdAt, 120));
    expect(ceoWakes(f, wake)).toHaveLength(1);
    expect((await noticesOn(f.issueId))[0]!.body).toContain("held by nobody");
  });

  // STUDIO-0131: bench of studio.39, 2 Dec 2026 (O1, O3). The CEO's wake was kept by the queue behind the live run of
  // the task's assignee; the queue returns no run for it, and the piece read it as refused and sent it again later.
  it("a CEO wake the queue keeps behind the assignee's live run counts as woken, and is not sent again", async () => {
    const f = await seed(withGestureRole);
    const blocker = await heldBlocker(f, { createdByAgentId: f.asker, assigneeUserId: f.owner });
    const kept: string[] = [];
    // The queue's answer when the task's assignee has a live run: the row is kept as deferred, no run is returned.
    const queue = vi.fn(async (agentId: string, request: Record<string, any>) => {
      const [row] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId, source: request.source,
        triggerDetail: request.triggerDetail, reason: "issue_execution_deferred", status: "deferred_issue_execution",
        requestedByActorType: request.requestedByActorType, requestedByActorId: request.requestedByActorId,
        idempotencyKey: request.idempotencyKey, payload: { ...request.payload, _paperclipWakeContext: request.contextSnapshot } }).returning();
      kept.push(row!.id);
      return null;
    });
    await pass(f, queue as never, after(blocker.createdAt, 1));
    expect(ceoWakes(f, queue as never)).toHaveLength(1);
    expect((await ceoRows(f)).filter(row => row.outcome === "woken")).toEqual([
      expect.objectContaining({ key: ownerAttentionBlockerKey(blocker), wakeupRequestId: kept[0], runId: null, keptBehindLiveRun: true }),
    ]);
    await pass(f, queue as never, after(blocker.createdAt, 12));
    await pass(f, queue as never, after(blocker.createdAt, 30));
    expect(ceoWakes(f, queue as never)).toHaveLength(1);
    expect(await noticesOn(f.issueId)).toHaveLength(1);
    expect((await ceoRows(f)).map(row => row.outcome)).toEqual(["noticed", "woken"]);
  });

  it("a blocker-attention wake for the same blocker kept behind a live run: the CEO is not woken a second time", async () => {
    const f = await seed(withGestureRole);
    const blocker = await heldBlocker(f, { createdByAgentId: f.asker, assigneeUserId: f.owner });
    await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.ceo, source: "automation", triggerDetail: "system",
      reason: "issue_execution_deferred", status: "deferred_issue_execution", requestedByActorType: "system",
      requestedByActorId: "issue-blocker-attention", idempotencyKey: `blocker_attention:blocker:${blocker.id}:0123456789abcdef`,
      payload: { issueId: f.issueId, mutation: "blocker_attention" } });
    const wake = spy();
    await pass(f, wake, after(blocker.createdAt, 1));
    expect(ceoWakes(f, wake)).toEqual([]);
    expect(await noticesOn(f.issueId)).toHaveLength(0);
  });

  // C. A card to the owner left unanswered.
  it("a card to the owner unanswered past the delay wakes the CEO once; a refused wake is tried again with the same notice", async () => {
    const f = await seed(ids => ({ ...withGestureRole(ids), unansweredCardAfterMinutes: 30 }));
    const written = await ask(f, card(f, "decision"));
    const refused = vi.fn().mockResolvedValue(null);
    await pass(f, refused, after(written.createdAt, 29));
    expect(refused).not.toHaveBeenCalled();
    await pass(f, refused, after(written.createdAt, 31));
    expect(ceoWakes(f, refused)).toHaveLength(1);
    const notices = await noticesOn(f.issueId);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain("CEO, you are woken once to review it, never to answer it in the owner's place");
    expect(notices[0]!.body).toContain(`/interactions/${written.id}/withdraw`);
    const wake = spy();
    await pass(f, wake, after(written.createdAt, 35));
    expect(ceoWakes(f, wake)).toEqual([]);
    await pass(f, wake, after(written.createdAt, 42));
    expect(ceoWakes(f, wake)).toHaveLength(1);
    expect(ceoWakes(f, wake)[0]).toMatchObject({ payload: { commentId: notices[0]!.id } });
    await pass(f, wake, after(written.createdAt, 24 * 60));
    expect(ceoWakes(f, wake)).toHaveLength(1);
    expect(await noticesOn(f.issueId)).toHaveLength(1);
    expect((await ceoRows(f)).map(row => row.outcome)).toEqual(["noticed", "deferred", "woken"]);
    // Never answered, never closed by the server.
    expect((await pendingFor(f)).map(row => [row.id, row.addresseeUserId])).toEqual([[written.id, f.owner]]);
  });
});
