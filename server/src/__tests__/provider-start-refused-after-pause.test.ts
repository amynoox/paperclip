import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRunEvents, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { logger } from "../middleware/logger.js";
import { heartbeatService } from "../services/heartbeat.js";
import { guardProviderStartAnnouncement, ProviderStartRefusedError } from "../services/provider-start-guard.js";

// STUDIO-0162: production, 13 Dec 2026. Run 6921079d (codex_local over SSH) was created at 17:39:51 and handed to
// its adapter at 17:39:57. A pause cancelled it at 17:40:09 (`agent_paused`) while the adapter was still preparing
// the remote workspace; codex_local registers no cancellation control and nothing else listened, so the adapter
// went on, announced its invocation (`adapter.invoke`) at 17:41:44 and started the engine. The pause stayed open
// until 17:45:39, when the lost controller lease finally aborted the run. A cancelled run now never starts its
// provider: its announcement is refused, the execution unwinds, and the pause closes without waiting for it.
const execute = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.js")>("../adapters/index.js");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute })) };
});
const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

type Ctx = {
  runId: string;
  signal?: AbortSignal;
  onMeta?: (meta: { adapterType: string; command: string }) => Promise<void>;
  onSpawn?: (meta: { pid: number; processGroupId: number | null; startedAt: string }) => Promise<void>;
  onCancellationReady?: () => Promise<void>;
};

suite("a run cancelled while its adapter prepares never starts its provider", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("provider-start-refused-");
    db = createDb(temporary.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), ownerId = randomUUID();
    await db.insert(authUsers).values({ id: ownerId, name: "Owner", email: `${ownerId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Pause during preparation", issuePrefix: `P${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: ownerId });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "CTO", role: "engineer", status: "idle", adapterType: "process",
      adapterConfig: {}, permissions: {}, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Prepared then paused", status: "todo", assigneeAgentId: agentId,
      responsibleUserId: ownerId });
    return { companyId, agentId, issueId };
  }

  /** A fake adapter that prepares (held by a gate), then announces its invocation and spawns, like codex_local. */
  function preparingAdapter(options: { registerControl?: boolean; preparationError?: Error } = {}) {
    let release!: () => void, entered!: (ctx: Ctx) => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const enteredCtx = new Promise<Ctx>(resolve => { entered = resolve; });
    const seen = { spawned: false, metaError: null as unknown };
    execute.mockReset();
    execute.mockImplementation(async (ctx: Ctx) => {
      if (options.registerControl) await ctx.onCancellationReady?.();
      entered(ctx);
      await gate; // remote workspace and CODEX_HOME sync
      if (options.preparationError) throw options.preparationError;
      try {
        await ctx.onMeta?.({ adapterType: "process", command: "engine" });
      } catch (error) {
        seen.metaError = error;
        throw error;
      }
      seen.spawned = true;
      return { exitCode: 0, signal: null, timedOut: false, summary: "Engine ran" };
    });
    return { release: () => release(), entered: enteredCtx, seen };
  }

  /** The server log lines of one run. */
  const linesOf = (spy: { mock: { calls: unknown[][] } }, runId: string) =>
    spy.mock.calls.filter(([fields]) => (fields as { runId?: unknown } | null)?.runId === runId);

  const invokeEvents = async (runId: string) =>
    db.select().from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, runId), eq(heartbeatRunEvents.eventType, "adapter.invoke")));

  it("replays 6921079d: paused while preparing, no adapter.invoke, no engine, and the pause closes at once", async () => {
    const f = await seed();
    const adapter = preparingAdapter();
    const heartbeat = heartbeatService(db);
    const errors = vi.spyOn(logger, "error"), infos = vi.spyOn(logger, "info");
    try {
      await heartbeat.invoke(f.agentId, "on_demand", { issueId: f.issueId }, "manual");
      const ctx = await adapter.entered;
      expect((await heartbeat.getRun(ctx.runId))?.status).toBe("running");
      await heartbeat.cancelActiveForAgent(f.agentId, "Agent paused");
      const cancelled = await heartbeat.getRun(ctx.runId);
      expect(cancelled).toMatchObject({ status: "cancelled", errorCode: "agent_paused" });
      // The preparation step in flight finishes, then the adapter announces its invocation.
      adapter.release();
      await heartbeat.waitForRunExecutionDrain(ctx.runId, { timeoutMs: 5_000 });
      // Since the official preparation abort (#23752) the pause aborts the run's signal itself, in this process: the
      // guard refuses the announcement with that abort reason (its first branch) before it reads the run.
      expect(adapter.seen.metaError).toBe(ctx.signal?.reason);
      expect((adapter.seen.metaError as Error).message).toBe("Agent paused");
      expect(adapter.seen.spawned).toBe(false);
      expect(await invokeEvents(ctx.runId)).toHaveLength(0);
      expect(ctx.signal?.aborted).toBe(true);
      // The run keeps the pause's cancellation; nothing rewrites it as an adapter failure.
      expect(await heartbeat.getRun(ctx.runId)).toMatchObject({ status: "cancelled", errorCode: "agent_paused" });
      // An expected end: one information line in the server log, and no error line.
      expect(linesOf(infos, ctx.runId)).toContainEqual([{ runId: ctx.runId, runStatus: "cancelled" }, "heartbeat execution stopped before provider startup"]);
      expect(linesOf(errors, ctx.runId)).toEqual([]);
      // Nothing in memory holds the pause: its stop sweep concludes without waiting for an engine run.
      expect(await heartbeat.stopInvocationsForAgents([f.agentId], "Agent lifecycle stop requested",
        { preservePauseDeferred: true, pauseStop: true })).toBe(true);
    } finally {
      errors.mockRestore();
      infos.mockRestore();
      adapter.release();
      await heartbeat.drainActiveRunExecutions();
    }
  }, 30_000);

  it("negative control: a preparation that fails by itself after the pause is still an error in the server log", async () => {
    const f = await seed();
    const adapter = preparingAdapter({ preparationError: new Error("remote workspace sync failed") });
    const heartbeat = heartbeatService(db);
    const errors = vi.spyOn(logger, "error"), infos = vi.spyOn(logger, "info");
    try {
      await heartbeat.invoke(f.agentId, "on_demand", { issueId: f.issueId }, "manual");
      const ctx = await adapter.entered;
      await heartbeat.cancelActiveForAgent(f.agentId, "Agent paused");
      adapter.release();
      await heartbeat.waitForRunExecutionDrain(ctx.runId, { timeoutMs: 5_000 });
      expect(adapter.seen.spawned).toBe(false);
      expect(await heartbeat.getRun(ctx.runId)).toMatchObject({ status: "cancelled", errorCode: "agent_paused" });
      expect(linesOf(errors, ctx.runId).map(([, message]) => message)).toEqual(["heartbeat execution failed"]);
      expect(linesOf(infos, ctx.runId).map(([, message]) => message)).not.toContain("heartbeat execution stopped before provider startup");
    } finally {
      errors.mockRestore();
      infos.mockRestore();
      adapter.release();
      await heartbeat.drainActiveRunExecutions();
    }
  }, 30_000);

  it("negative control: a run that is not cancelled still announces its invocation and starts its engine", async () => {
    const f = await seed();
    const adapter = preparingAdapter();
    const heartbeat = heartbeatService(db);
    try {
      await heartbeat.invoke(f.agentId, "on_demand", { issueId: f.issueId }, "manual");
      const ctx = await adapter.entered;
      adapter.release();
      await heartbeat.waitForRunExecutionDrain(ctx.runId, { timeoutMs: 5_000 });
      expect(adapter.seen.metaError).toBeNull();
      expect(adapter.seen.spawned).toBe(true);
      expect(await invokeEvents(ctx.runId)).toHaveLength(1);
      expect((await heartbeat.getRun(ctx.runId))?.status).not.toBe("cancelled");
    } finally {
      adapter.release();
      await heartbeat.drainActiveRunExecutions();
    }
  }, 30_000);

  it("negative control: an adapter with its own cancellation control keeps its announcement path", async () => {
    const f = await seed();
    const adapter = preparingAdapter({ registerControl: true });
    const heartbeat = heartbeatService(db);
    try {
      await heartbeat.invoke(f.agentId, "on_demand", { issueId: f.issueId }, "manual");
      const ctx = await adapter.entered;
      adapter.release();
      await heartbeat.waitForRunExecutionDrain(ctx.runId, { timeoutMs: 5_000 });
      expect(adapter.seen.metaError).toBeNull();
      expect(adapter.seen.spawned).toBe(true);
      expect(await invokeEvents(ctx.runId)).toHaveLength(1);
    } finally {
      adapter.release();
      await heartbeat.drainActiveRunExecutions();
    }
  }, 30_000);
});

describe("provider start announcement guard", () => {
  const meta = { adapterType: "codex_local", command: "codex" };
  function guard(status: string | null, providerOwned = false) {
    const controller = new AbortController();
    const onMeta = vi.fn(async () => undefined);
    const readRunStatus = vi.fn(async () => status);
    return { controller, onMeta, readRunStatus,
      announce: guardProviderStartAnnouncement({ runId: "run", controller, onMeta, readRunStatus, providerOwned: () => providerOwned }) };
  }

  for (const status of ["cancelled", "failed", "succeeded", "timed_out", null]) {
    it(`refuses the announcement of a ${status ?? "missing"} run and aborts its controller`, async () => {
      const g = guard(status);
      await expect(g.announce(meta)).rejects.toBeInstanceOf(ProviderStartRefusedError);
      expect(g.onMeta).not.toHaveBeenCalled();
      expect(g.controller.signal.aborted).toBe(true);
      expect(g.controller.signal.reason).toBeInstanceOf(ProviderStartRefusedError);
    });
  }

  it("lets a running run announce itself", async () => {
    const g = guard("running");
    await g.announce(meta);
    expect(g.onMeta).toHaveBeenCalledWith(meta);
    expect(g.controller.signal.aborted).toBe(false);
  });

  it("keeps the reason of a signal aborted earlier, such as a lost controller lease", async () => {
    const g = guard("running");
    const lost = new Error("legacy controller lease lost");
    g.controller.abort(lost);
    await expect(g.announce(meta)).rejects.toBe(lost);
    expect(g.readRunStatus).not.toHaveBeenCalled();
    expect(g.onMeta).not.toHaveBeenCalled();
  });

  it("leaves an announcement alone once a live process or an adapter control owns the run", async () => {
    const g = guard("cancelled", true);
    await g.announce(meta);
    expect(g.readRunStatus).not.toHaveBeenCalled();
    expect(g.onMeta).toHaveBeenCalledWith(meta);
  });
});
