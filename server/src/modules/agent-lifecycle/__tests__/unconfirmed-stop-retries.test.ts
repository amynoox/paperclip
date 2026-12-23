import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../../../services/agent-lifecycle.js";
import { UNCONFIRMED_STOP_FAST_PASSES, wakeStoppingAgentLifecycleInTransaction } from "../adapters/postgres.js";

// STUDIO-0195: a deletion whose remote stop nothing can prove is retried once an hour after its first passes.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_LIFECYCLE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("retries of a deletion whose remote stop is unconfirmed", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external); }
    else { database = await startEmbeddedPostgresTestDatabase("paperclip-unconfirmed-stop-"); db = createDb(database.connectionString); }
  }, 90_000);
  afterAll(async () => { if (external) await closeRegisteredClients(external); else await database?.cleanup(); });

  const row = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0];
  const operation = async (id: string) => (await row(id)).lifecycleOperation as unknown as Record<string, unknown>;

  async function stopping(command: "delete" | "pause") {
    const id = randomUUID();
    const [company] = await db.insert(companies).values({ name: "Unconfirmed stop", issuePrefix: `U${id.slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Remote agent",
      adapterType: "process", status: "idle", lifecycleState: "ready" }).returning();
    let host: "complete" | { pending: string } = { pending: "remote_stop_unconfirmed" };
    let calls = 0;
    const work = configureAgentLifecycle(db, {
      requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: async () => { calls += 1; return host; },
    });
    if (command === "delete") await createAgentLifecycle(db).terminateAgent(agent.id);
    else await createAgentLifecycle(db).pauseAgent(agent.id);
    // The command starts a first pass by itself: wait for its end, or it would share the lease with the test's passes.
    await expect.poll(async () => {
      const { leaseOwner, retryAt } = await operation(agent.id);
      return calls > 0 && !leaseOwner && Boolean(retryAt);
    }, { timeout: 10_000 }).toBe(true);
    await db.update(agents).set({ lifecycleOperation: { id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts: 0 } })
      .where(eq(agents.id, agent.id));
    return {
      id: agent.id, work, calls: () => calls, answer: (value: typeof host) => { host = value; },
      /** One pass made due now; returns the wait it left before the next one. */
      async pass() {
        const { retryAt: _retryAt, ...due } = await operation(agent.id);
        await db.update(agents).set({ lifecycleOperation: due as never }).where(eq(agents.id, agent.id));
        const before = Date.now();
        await work.process(agent.id);
        return Date.parse(String((await operation(agent.id)).retryAt)) - before;
      },
      /** As if this many passes had already ended on the unconfirmed stop. */
      async after(passes: number) {
        await db.update(agents).set({ lifecycleOperation: { ...await operation(agent.id),
          pendingReason: "remote_stop_unconfirmed", pendingPasses: passes, unconfirmedStopPasses: passes } as never })
          .where(eq(agents.id, agent.id));
      },
    };
  }
  const around = (value: number, expected: number) => {
    expect(value).toBeGreaterThanOrEqual(expected);
    expect(value).toBeLessThan(expected + MINUTE / 2);
  };

  it("keeps the usual pace for the first passes, then waits an hour", async () => {
    const f = await stopping("delete");
    try {
      const waits: number[] = [];
      for (let pass = 1; pass <= UNCONFIRMED_STOP_FAST_PASSES + 2; pass += 1) waits.push(await f.pass());
      around(waits[0], 2_000);
      for (const wait of waits.slice(5, UNCONFIRMED_STOP_FAST_PASSES)) around(wait, MINUTE);
      around(waits[UNCONFIRMED_STOP_FAST_PASSES], HOUR);
      around(waits[UNCONFIRMED_STOP_FAST_PASSES + 1], HOUR);
      expect(await row(f.id)).toMatchObject({ lifecycleState: "terminating", lifecycleError: null });
      expect(await operation(f.id)).toMatchObject({ pendingReason: "remote_stop_unconfirmed" });
    } finally { await f.work.stop(); }
  });

  it("does not start another pass before the hour, and starts it after", async () => {
    const f = await stopping("delete");
    try {
      await f.after(UNCONFIRMED_STOP_FAST_PASSES);
      await f.pass();
      const calls = f.calls();
      await f.work.sweep();
      expect(f.calls()).toBe(calls);
      await db.update(agents).set({ lifecycleOperation: { ...await operation(f.id),
        retryAt: new Date(Date.now() - 1_000).toISOString() } as never }).where(eq(agents.id, f.id));
      await f.work.sweep();
      expect(f.calls()).toBe(calls + 1);
    } finally { await f.work.stop(); }
  });

  it("never slows a pause", async () => {
    const f = await stopping("pause");
    try {
      await f.after(UNCONFIRMED_STOP_FAST_PASSES + 50);
      around(await f.pass(), MINUTE);
      expect((await row(f.id)).lifecycleState).toBe("pausing");
    } finally { await f.work.stop(); }
  });

  it("never slows another reason to wait, and does not count its passes", async () => {
    const f = await stopping("delete");
    try {
      f.answer({ pending: "run_process_alive" });
      for (let pass = 1; pass <= UNCONFIRMED_STOP_FAST_PASSES + 3; pass += 1) await f.pass();
      around(await f.pass(), MINUTE);
      f.answer({ pending: "remote_stop_unconfirmed" });
      around(await f.pass(), MINUTE);
      expect(await operation(f.id)).toMatchObject({ unconfirmedStopPasses: 1 });
      await f.after(UNCONFIRMED_STOP_FAST_PASSES + 50);
      f.answer({ pending: "run_process_alive" });
      around(await f.pass(), MINUTE);
    } finally { await f.work.stop(); }
  });

  it("a released machine starts a pass at once, and a stop that is proven still ends the deletion", async () => {
    const f = await stopping("delete");
    try {
      await f.after(UNCONFIRMED_STOP_FAST_PASSES);
      around(await f.pass(), HOUR);
      const calls = f.calls();
      expect(await db.transaction(tx => wakeStoppingAgentLifecycleInTransaction(tx, f.id, async () => {}))).toBe(true);
      expect(await operation(f.id)).not.toHaveProperty("retryAt");
      f.answer("complete");
      await f.work.sweep();
      expect(f.calls()).toBeGreaterThan(calls);
      expect((await row(f.id)).lifecycleState).toBe("terminated");
    } finally { await f.work.stop(); }
  });

  it("a deletion asked again starts a pass at once, at the usual pace", async () => {
    const f = await stopping("delete");
    try {
      await f.after(UNCONFIRMED_STOP_FAST_PASSES);
      around(await f.pass(), HOUR);
      const calls = f.calls();
      const again = await createAgentLifecycle(db).terminateAgent(f.id);
      expect(again?.lifecycleState).toBe("terminating");
      await expect.poll(async () => {
        const { leaseOwner, retryAt } = await operation(f.id);
        return f.calls() > calls && !leaseOwner && Boolean(retryAt);
      }, { timeout: 10_000 }).toBe(true);
      expect(await operation(f.id)).toMatchObject({ unconfirmedStopPasses: 1 });
      expect(Date.parse(String((await operation(f.id)).retryAt)) - Date.now()).toBeLessThan(2 * MINUTE);
      await f.after(UNCONFIRMED_STOP_FAST_PASSES);
      await f.pass();
      f.answer("complete");
      await createAgentLifecycle(db).terminateAgent(f.id);
      await expect.poll(async () => (await row(f.id)).lifecycleState, { timeout: 10_000 }).toBe("terminated");
    } finally { await f.work.stop(); }
  });

  it("a deletion asked again during a pass is followed by another pass at once", async () => {
    const f = await stopping("delete");
    try {
      await f.after(UNCONFIRMED_STOP_FAST_PASSES + 5);
      await db.update(agents).set({ lifecycleOperation: { ...await operation(f.id), leaseOwner: randomUUID(),
        leaseUntil: new Date(Date.now() + MINUTE).toISOString() } as never }).where(eq(agents.id, f.id));
      await createAgentLifecycle(db).terminateAgent(f.id);
      const op = await operation(f.id);
      expect(op).toMatchObject({ recheckRequested: true });
      expect(op).not.toHaveProperty("unconfirmedStopPasses");
    } finally { await f.work.stop(); }
  });

  it("a retry goes back to the usual pace, and a repeated deletion of a deleted agent changes nothing", async () => {
    const f = await stopping("delete");
    try {
      await f.after(UNCONFIRMED_STOP_FAST_PASSES + 5);
      await createAgentLifecycle(db).retry(f.id);
      await expect.poll(async () => {
        const { leaseOwner, retryAt } = await operation(f.id);
        return !leaseOwner && Boolean(retryAt);
      }, { timeout: 10_000 }).toBe(true);
      expect(await operation(f.id)).toMatchObject({ unconfirmedStopPasses: 1 });
      f.answer("complete");
      await createAgentLifecycle(db).retry(f.id);
      await expect.poll(async () => (await row(f.id)).lifecycleState, { timeout: 10_000 }).toBe("terminated");
      const done = await row(f.id);
      const calls = f.calls();
      await createAgentLifecycle(db).terminateAgent(f.id);
      expect(await row(f.id)).toEqual(done);
      expect(f.calls()).toBe(calls);
    } finally { await f.work.stop(); }
  });
});
