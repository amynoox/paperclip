import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentWakeupRequests, agents, companies, createDb, issues, issueThreadInteractions, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { attentionService } from "../services/attention.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { buildHostServices } from "../services/plugin-host-services.js";

// STUDIO-0196: a plugin asks a person a question, then the reason to ask disappears. It must be able to take its own
// card back, and no other card.
describe("a plugin withdraws its own question", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("plugin-interaction-withdraw-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Withdrawn questions", defaultResponsibleUserId: "board",
      issuePrefix: `W${companyId.slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({ id: agentId, companyId, name: "Executor", adapterType: "process", status: "idle", permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Waiting task", status: "in_progress", assigneeAgentId: agentId });
    return { companyId, agentId, issueId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const hosts: Array<{ dispose(): void }> = [];
  function host(plugin = "plugin-one") {
    const services = buildHostServices(db, plugin, plugin, {
      forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }),
    } as any);
    hosts.push(services);
    return services;
  }
  afterAll(() => { for (const entry of hosts) entry.dispose(); });

  const question = (idempotencyKey: string) => ({
    kind: "ask_user_questions" as const,
    idempotencyKey,
    title: "Not enough machines",
    continuationPolicy: "none" as const,
    payload: {
      version: 1 as const,
      questions: [{
        id: "next", prompt: "What next?", selectionMode: "single" as const, required: true,
        options: [{ id: "wait", label: "Wait" }, { id: "stop", label: "Stop" }],
      }],
    },
  });
  const ask = (f: Fixture, key: string, services = host(), extra: Record<string, unknown> = {}) =>
    services.issues.createInteraction({ companyId: f.companyId, issueId: f.issueId, interaction: question(key), ...extra } as any);
  const withdraw = (f: Fixture, id: string, key: string, services = host(), extra: Record<string, unknown> = {}) =>
    services.issues.withdrawInteraction({
      companyId: f.companyId, issueId: f.issueId, interactionId: id, idempotencyKey: key, reason: "Enough machines now.", ...extra,
    } as any);
  const stored = async (id: string) =>
    (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id)))[0]!;
  const cards = async (f: Fixture) => (await attentionService(db).list(f.companyId, { userId: "board", view: "all" as any })).items
    .filter((item: any) => item.sourceKind === "issue_thread_interaction");
  const refusal = /is not a question of this plugin on this issue/;

  it("leaves the decisions list with its reason, a trace, and wakes nobody", async () => {
    const f = await seed();
    const card = await ask(f, "fleet/1");
    expect(await cards(f)).toHaveLength(1);

    const withdrawn = await withdraw(f, card.id, "fleet/1");
    expect(withdrawn).toMatchObject({
      id: card.id, status: "cancelled",
      result: { version: 1, outcome: "withdrawn", reason: "Enough machines now.", answers: [] },
    });
    expect(await cards(f)).toHaveLength(0);
    expect(await stored(card.id)).toMatchObject({ status: "cancelled", resolvedByAgentId: null, resolvedByUserId: null });

    const traces = await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, f.issueId), eq(activityLog.action, "issue.thread_interaction_withdrawn")));
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({ actorType: "plugin", actorId: "plugin-one" });
    expect(traces[0]!.details).toMatchObject({ interactionId: card.id, interactionKind: "ask_user_questions", interactionStatus: "cancelled", reason: "Enough machines now." });

    // A repeated call changes nothing and leaves no second trace.
    expect(await withdraw(f, card.id, "fleet/1")).toMatchObject({ id: card.id, status: "cancelled" });
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, f.issueId), eq(activityLog.action, "issue.thread_interaction_withdrawn")))).toHaveLength(1);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toHaveLength(0);
  });

  it("takes back a card left on a closed task, which would otherwise come back with it", async () => {
    const f = await seed();
    const card = await ask(f, "fleet/closed");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
    expect((await stored(card.id)).status).toBe("pending");

    expect(await withdraw(f, card.id, "fleet/closed")).toMatchObject({ status: "cancelled" });
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
    expect(await cards(f)).toHaveLength(0);
  });

  it("keeps the closed task refusal for an agent, whatever the option says", async () => {
    const f = await seed();
    const card = await ask(f, "fleet/agent");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
    await expect(issueThreadInteractionService(db).withdrawInteraction(
      { id: f.issueId, companyId: f.companyId, status: "done" }, card.id, {}, { agentId: f.agentId, userId: null },
      { allowClosedIssueForOwnPlugin: true },
    )).rejects.toThrow();
    expect((await stored(card.id)).status).toBe("pending");
  });

  it("refuses another key, an empty key and another task", async () => {
    const f = await seed(), other = await seed();
    const otherIssueId = randomUUID();
    await db.insert(issues).values({ id: otherIssueId, companyId: f.companyId, title: "Other task", status: "in_progress" });
    const card = await ask(f, "fleet/key");
    await expect(withdraw(f, card.id, "fleet/other")).rejects.toThrow(refusal);
    await expect(withdraw(f, card.id, "")).rejects.toThrow(refusal);
    await expect(withdraw(f, card.id, "fleet/key", host(), { issueId: otherIssueId })).rejects.toThrow(refusal);
    await expect(withdraw(f, randomUUID(), "fleet/key")).rejects.toThrow(refusal);
    // Another company, named with its own task or with this one.
    await expect(withdraw(other, card.id, "fleet/key")).rejects.toThrow(refusal);
    await expect(withdraw(f, card.id, "fleet/key", host(), { companyId: other.companyId })).rejects.toThrow();
    expect((await stored(card.id)).status).toBe("pending");
  });

  it("refuses the card of another plugin, even after asking for it again with the same key", async () => {
    const f = await seed();
    const card = await ask(f, "fleet/shared");
    const second = host("plugin-two");
    await expect(withdraw(f, card.id, "fleet/shared", second)).rejects.toThrow(refusal);
    // The same key gives the existing card back; that does not make it the second plugin's card.
    const again = await ask(f, "fleet/shared", second);
    expect(again.id).toBe(card.id);
    await expect(withdraw(f, card.id, "fleet/shared", second)).rejects.toThrow(refusal);
    expect((await stored(card.id)).status).toBe("pending");
    expect(await withdraw(f, card.id, "fleet/shared")).toMatchObject({ status: "cancelled" });
  });

  it("refuses the card of a role, of a person and of the server", async () => {
    const f = await seed();
    const service = issueThreadInteractionService(db);
    const issue = { id: f.issueId, companyId: f.companyId, status: "in_progress" };
    const byRole = await ask(f, "card/role", host(), { authorAgentId: f.agentId });
    await expect(withdraw(f, byRole.id, "card/role")).rejects.toThrow(refusal);
    const byPerson = await service.create(issue as any, question("card/person") as any, { agentId: null, userId: "board" });
    await expect(withdraw(f, byPerson.id, "card/person")).rejects.toThrow(refusal);
    const byServer = await service.create(issue as any, question("card/server") as any, { agentId: null, userId: null });
    await expect(withdraw(f, byServer.id, "card/server")).rejects.toThrow(refusal);
    for (const card of [byPerson, byServer]) expect((await stored(card.id)).status).toBe("pending");
  });

  it("refuses another kind of card", async () => {
    const f = await seed();
    const services = host();
    const card = await services.issues.createInteraction({
      companyId: f.companyId, issueId: f.issueId,
      interaction: { kind: "request_confirmation", idempotencyKey: "confirm/1", title: "Confirm", payload: { version: 1, prompt: "Go on?" } },
    } as any);
    await expect(withdraw(f, card.id, "confirm/1", services)).rejects.toThrow(refusal);
    expect((await stored(card.id)).status).toBe("pending");
  });

  it("does not undo an answer that was already given", async () => {
    const f = await seed();
    const card = await ask(f, "fleet/answered");
    await issueThreadInteractionService(db).answerQuestions(
      { id: f.issueId, companyId: f.companyId, status: "in_progress" }, card.id,
      { answers: [{ questionId: "next", optionIds: ["wait"] }] } as any, { agentId: null, userId: "board" });
    await expect(withdraw(f, card.id, "fleet/answered")).rejects.toThrow();
    expect(await stored(card.id)).toMatchObject({ status: "answered", resolvedByUserId: "board" });
  });

  it("refuses the card of the server after the plugin logged a creation of its own for it", async () => {
    const f = await seed();
    const services = host();
    const card = await issueThreadInteractionService(db).create(
      { id: f.issueId, companyId: f.companyId } as any, question("card/forged") as any, { agentId: null, userId: null });
    await services.activity.log({
      companyId: f.companyId, message: "issue.thread_interaction_created", entityType: "issue", entityId: f.issueId,
      metadata: { interactionId: card.id, createdByPluginId: "plugin-one" },
    });
    await expect(withdraw(f, card.id, "card/forged", services)).rejects.toThrow(refusal);
    // Asking with the same key gives the card of the server back; the trace of that call does not claim it either.
    expect((await ask(f, "card/forged", services)).id).toBe(card.id);
    await expect(withdraw(f, card.id, "card/forged", services)).rejects.toThrow(refusal);
    expect((await stored(card.id)).status).toBe("pending");
  });

  it("writes one creation trace for a new card and keeps the plugin's own card its own after a repeated ask", async () => {
    const f = await seed();
    const created = () => db.select().from(activityLog).where(and(
      eq(activityLog.entityId, f.issueId), eq(activityLog.action, "issue.thread_interaction_created")));
    const card = await ask(f, "fleet/twice");
    expect(await created()).toHaveLength(1);
    expect((await created())[0]!.details).toMatchObject({
      interactionId: card.id, interactionKind: "ask_user_questions", interactionStatus: "pending", continuationPolicy: "none",
      sourcePluginId: "plugin-one", createdByPluginId: "plugin-one",
    });
    expect((await ask(f, "fleet/twice")).id).toBe(card.id);
    expect(await withdraw(f, card.id, "fleet/twice")).toMatchObject({ status: "cancelled" });
  });

  it("spends the key: only a new key asks again", async () => {
    const f = await seed();
    const card = await ask(f, "fleet/spent");
    await withdraw(f, card.id, "fleet/spent");
    expect(await ask(f, "fleet/spent")).toMatchObject({ id: card.id, status: "cancelled" });
    expect(await cards(f)).toHaveLength(0);
    const next = await ask(f, "fleet/spent/2");
    expect(next).toMatchObject({ status: "pending" });
    expect(next.id).not.toBe(card.id);
    expect(await cards(f)).toHaveLength(1);
  });

  it("completes a withdrawal whose trace is missing, and lets two calls at once both succeed", async () => {
    const f = await seed();
    const traces = () => db.select().from(activityLog).where(and(
      eq(activityLog.entityId, f.issueId), eq(activityLog.action, "issue.thread_interaction_withdrawn")));
    const card = await ask(f, "fleet/trace");
    await issueThreadInteractionService(db).withdrawInteraction(
      { id: f.issueId, companyId: f.companyId, status: "in_progress" }, card.id, { reason: "Interrupted." },
      { agentId: null, userId: null }, { allowClosedIssueForOwnPlugin: true });
    expect(await traces()).toHaveLength(0);
    await withdraw(f, card.id, "fleet/trace");
    expect((await traces()).map((trace) => trace.details)).toEqual([expect.objectContaining({ interactionId: card.id, reason: "Interrupted." })]);

    const both = await ask(f, "fleet/both");
    const results = await Promise.all([withdraw(f, both.id, "fleet/both"), withdraw(f, both.id, "fleet/both")]);
    expect(results.map((result: any) => [result.id, result.status])).toEqual([[both.id, "cancelled"], [both.id, "cancelled"]]);
  });

  it("wakes nobody, even for a card whose answer would wake the assignee", async () => {
    const f = await seed();
    const services = host();
    const card = await services.issues.createInteraction({
      companyId: f.companyId, issueId: f.issueId,
      interaction: { ...question("fleet/wake"), continuationPolicy: "wake_assignee" },
    } as any);
    await withdraw(f, card.id, "fleet/wake", services);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toHaveLength(0);
  });
});
