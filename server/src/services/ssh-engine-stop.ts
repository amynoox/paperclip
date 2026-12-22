// The stop of a cancelled run's program on its ssh machine.
//
// Cancelling a run ends its local ssh client at once. That says nothing about the program the client started on the
// machine: a machine that went silent keeps it running, and it goes on as soon as the machine is back. The run's
// lease is released as before; what is still unproven is written on it, and holds the task against ANOTHER agent only
// (conversation-continuation.ts). The machine is then asked again, apart from every other sweep, until it says that
// the program is gone.
//
// This is not a `pending_cleanup` lease on purpose: an ssh lease has nothing to tear down, that queue is worked one
// lease after the other (a silent machine would delay the sandboxes), it warns an operator after five attempts, and
// it would also lengthen the stop proof of a paused agent.
//
// Observation only: nothing here sends a signal to the program, or stops anything on the machine.
import { and, eq, gt, sql } from "drizzle-orm";
import { environmentLeases, environments, heartbeatRuns, type Db } from "@paperclipai/db";
import type { Environment, EnvironmentLease } from "@paperclipai/shared";
import { readSshEngines, type SshConnectionConfig } from "@paperclipai/adapter-utils/ssh";
import { logger } from "../middleware/logger.js";
import { SSH_ENGINE_STOP_KEY } from "./conversation-continuation.js";
import { registerDeadlineWork } from "./deadline-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { resolveEnvironmentDriverConfigForRuntime } from "./environment-config.js";
import { notifyDeferredExecutionWork } from "./deferred-execution-notifications.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";

/**
 * The longest a task waits, counted from the end of the previous run, for a program nobody can observe. The local ssh
 * client that used to hold the task in this case lived as long as its connection did, about two hours (the system's
 * TCP keepalive). The same length keeps that behaviour, comes long after the note at ten minutes that says what holds
 * the task, and never leaves a task waiting for a machine that will not come back.
 */
export const SSH_ENGINE_STOP_HOLD_MS = 2 * 60 * 60_000;
/** Between two looks at the machines. Another agent's start follows the machine's return by this plus one connection. */
export const SSH_ENGINE_STOP_OBSERVE_INTERVAL_MS = 60_000;

/** Right after the release a reachable machine is asked again for this long: the program needs a moment to leave. */
const FIRST_POLL_MS = 10_000;
const FIRST_POLL_SPACING_MS = 1_000;
const PROBE_TIMEOUT_MS = 20_000;

const machineKey = (config: SshConnectionConfig) => `${config.username}@${config.host}:${config.port}`;
const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref(); });

type EnvironmentIdentity = Pick<Environment, "id" | "driver" | "config">;
type LeaseIdentity = Pick<EnvironmentLease, "id" | "companyId" | "issueId" | "heartbeatRunId" | "metadata">;

/** How to reach the machine of an environment now; null when it is gone or is no longer an ssh one. */
async function readMachine(db: Db, environment: EnvironmentIdentity | null, lease: LeaseIdentity): Promise<SshConnectionConfig | null> {
  if (!environment || environment.driver !== "ssh") return null;
  const parsed = await resolveEnvironmentDriverConfigForRuntime(db, lease.companyId, environment, {
    issueId: lease.issueId, heartbeatRunId: lease.heartbeatRunId,
  });
  return parsed.driver === "ssh" ? parsed.config : null;
}

/** False once the environment names another machine or account: the one of this run can no longer be asked, and
 * nothing holds the task then. */
const isMachineOf = (lease: LeaseIdentity, config: SshConnectionConfig) => lease.metadata?.host === config.host
  && lease.metadata?.port === config.port && lease.metadata?.username === config.username;

/**
 * Call right before the release of an ssh run lease, while it still holds the task, so nothing starts in between. For
 * a cancelled run whose program had been started, writes the awaited stop on the lease and returns true. Every other
 * run is left as it is.
 */
export async function awaitSshEngineStop(db: Db, lease: LeaseIdentity): Promise<boolean> {
  if (!lease.heartbeatRunId || !lease.issueId) return false;
  const [run] = await db.select({ status: heartbeatRuns.status, runtimeMode: heartbeatRuns.runtimeMode,
    processPid: heartbeatRuns.processPid, processGroupId: heartbeatRuns.processGroupId, finishedAt: heartbeatRuns.finishedAt,
  }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, lease.heartbeatRunId), eq(heartbeatRuns.companyId, lease.companyId)));
  if (!run || run.status !== "cancelled" || run.runtimeMode !== "legacy" || (!run.processPid && !run.processGroupId)) return false;
  const sinceMs = run.finishedAt?.getTime() ?? Date.now();
  const holdUntilMs = sinceMs + SSH_ENGINE_STOP_HOLD_MS;
  if (holdUntilMs <= Date.now()) return false;
  await db.transaction(async tx => {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.sshEngineStops);
    await tx.update(environmentLeases).set({
      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
        [SSH_ENGINE_STOP_KEY]: { state: "awaited", since: new Date(sinceMs).toISOString(), holdUntilMs },
      })}::jsonb`,
    }).where(eq(environmentLeases.id, lease.id));
  });
  return true;
}

/** The question being put to a machine: the runs it is asked about, and until when it is asked again. */
type Look = { leases: Map<string, LeaseIdentity>; until: number; done: Promise<void> };
const looks = new Map<string, Look>();

/**
 * Asks a machine for the programs of these runs, and again for `pollMs` while one is still there. A machine is asked
 * over one connection at a time: a call during a look joins it, and its runs are in the next question. A machine that
 * does not answer ends the look for all of them; the next observation asks again.
 */
function askMachine(db: Db, config: SshConnectionConfig, leases: readonly LeaseIdentity[], pollMs: number): Promise<void> {
  const key = machineKey(config);
  const running = looks.get(key);
  const look: Look = running ?? { leases: new Map(), until: 0, done: Promise.resolve() };
  for (const lease of leases) look.leases.set(lease.id, lease);
  look.until = Math.max(look.until, Date.now() + pollMs);
  if (running) return running.done;
  looks.set(key, look);
  look.done = (async () => {
    try {
      while (look.leases.size > 0) {
        const asked = [...look.leases.values()];
        const answer = await readSshEngines(config, asked.map(lease => lease.heartbeatRunId!), { timeoutMs: PROBE_TIMEOUT_MS });
        if (!answer) return;
        for (const lease of asked) {
          const outcome = answer.gone.has(lease.heartbeatRunId!) ? "gone"
            : answer.unrecorded.has(lease.heartbeatRunId!) ? "no_record" : null;
          if (!outcome) continue;
          look.leases.delete(lease.id);
          await settleSafely(db, lease, outcome);
        }
        if ([...look.leases.keys()].some(id => !asked.some(lease => lease.id === id))) continue;
        if (Date.now() >= look.until) return;
        if (look.leases.size > 0) await sleep(FIRST_POLL_SPACING_MS);
      }
    } finally {
      looks.delete(key);
    }
  })();
  return look.done;
}

/**
 * Call right after that release, without waiting for it: a reachable machine is asked at once, so its answer costs the
 * next agent a few seconds and not a whole interval. A silent one is left to the observation. Never throws.
 */
export async function settleSshEngineStopSoon(db: Db, environment: EnvironmentIdentity | null,
  lease: LeaseIdentity): Promise<void> {
  try {
    const config = await readMachine(db, environment, lease);
    if (!config || !isMachineOf(lease, config)) return await settle(db, lease, "cannot_ask");
    await askMachine(db, config, [lease], FIRST_POLL_MS);
  } catch (err) {
    logger.warn({ err, leaseId: lease.id, runId: lease.heartbeatRunId }, "could not ask the machine of a cancelled ssh run for its program");
  }
}

/**
 * Only `gone` is a proof. `no_record`: the machine answered and holds no record of the run (its program was launched
 * by an earlier version, or never came to its start, or its record could not be written); no later look can say more,
 * so the task goes on as it did before the stop was awaited.
 */
type Outcome = "gone" | "no_record" | "cannot_ask" | "bound_reached";
const isAwaited = sql`${environmentLeases.metadata}->${sql.raw(`'${SSH_ENGINE_STOP_KEY}'`)}->>'state' = 'awaited'`;

/** Ends the hold and offers the waiting work again, through the same path as the release of a lease. */
async function settle(db: Db, lease: LeaseIdentity, outcome: Outcome) {
  const settled = await db.transaction(async tx => {
    const [row] = await tx.update(environmentLeases).set({
      metadata: sql`${environmentLeases.metadata} || ${JSON.stringify({
        [SSH_ENGINE_STOP_KEY]: { state: "settled", outcome, at: new Date().toISOString() },
      })}::jsonb`,
      updatedAt: new Date(),
    }).where(and(eq(environmentLeases.id, lease.id), isAwaited)).returning({ id: environmentLeases.id });
    if (!row) return false;
    await notifyDeferredExecutionWork(tx, { companyId: lease.companyId });
    await promoteDeferredWorkIntents(tx, { companyId: lease.companyId, trigger: "lock_released",
      issueId: lease.issueId, runId: lease.heartbeatRunId });
    return true;
  });
  if (settled) logger.info({ leaseId: lease.id, runId: lease.heartbeatRunId, issueId: lease.issueId, outcome },
    "the awaited stop of a cancelled ssh run's program is settled");
}

const settleSafely = (db: Db, lease: LeaseIdentity, outcome: Outcome) => settle(db, lease, outcome)
  .catch(err => logger.warn({ err, leaseId: lease.id }, "could not settle the awaited stop of an ssh run's program"));

// The awaited stops are on leases released since the bound: the last use, then the key, narrow the read.
const awaitedStops = () => and(
  gt(environmentLeases.lastUsedAt, new Date(Date.now() - 2 * SSH_ENGINE_STOP_HOLD_MS)),
  eq(environmentLeases.provider, "ssh"),
  isAwaited,
);

async function observe(db: Db): Promise<void> {
  const rows = await db.select({
    lease: { id: environmentLeases.id, companyId: environmentLeases.companyId, issueId: environmentLeases.issueId,
      heartbeatRunId: environmentLeases.heartbeatRunId, metadata: environmentLeases.metadata },
    holdUntilMs: sql<string | null>`${environmentLeases.metadata}->${sql.raw(`'${SSH_ENGINE_STOP_KEY}'`)}->>'holdUntilMs'`,
    environment: { id: environments.id, driver: environments.driver, config: environments.config },
  }).from(environmentLeases)
    .leftJoin(environments, eq(environments.id, environmentLeases.environmentId))
    .where(awaitedStops());
  const machines = new Map<string, { config: SshConnectionConfig; leases: LeaseIdentity[] }>();
  // Read once per environment in a look: each read of its key is written in the secrets' access log.
  const configs = new Map<string, Promise<SshConnectionConfig | null>>();
  for (const { lease, holdUntilMs, environment } of rows) {
    if (!(Number(holdUntilMs) > Date.now())) { await settleSafely(db, lease, "bound_reached"); continue; }
    try {
      const key = `${lease.companyId}:${environment?.id}`;
      if (!configs.has(key)) configs.set(key, readMachine(db, environment as EnvironmentIdentity | null, lease));
      const config = await configs.get(key)!;
      if (!config || !isMachineOf(lease, config)) { await settleSafely(db, lease, "cannot_ask"); continue; }
      const machine = machines.get(machineKey(config)) ?? { config, leases: [] };
      machine.leases.push(lease);
      machines.set(machineKey(config), machine);
    } catch (err) {
      logger.warn({ err, leaseId: lease.id }, "could not read how to reach the machine of a cancelled ssh run");
    }
  }
  // One connection per machine, whatever the number of runs; the machines do not wait for each other.
  await Promise.all([...machines.values()].map(({ config, leases }) => askMachine(db, config, leases, 0)));
}

let observing: Promise<void> | null = null;

/** One look at every machine that owes the proof of a stop. A call during a look joins it. Never throws. */
export function observeAwaitedSshEngineStops(db: Db): Promise<void> {
  observing ??= observe(db)
    .catch(err => logger.warn({ err }, "could not observe the awaited stops of ssh runs"))
    .finally(() => { observing = null; });
  return observing;
}

/**
 * Keeps looking, one interval after another, while a stop is awaited; nothing runs otherwise. The first look comes one
 * interval after the release, which has asked the machine itself, and right after a restart for a stop awaited before.
 */
export function registerSshEngineStopWork(db: Db, coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  canRun: () => boolean) {
  let lookedAt = 0;
  const next = async () => {
    const [row] = await db.select({
      first: sql<string | null>`min(extract(epoch from coalesce(${environmentLeases.releasedAt}, now())) * 1000)`,
    }).from(environmentLeases).where(awaitedStops());
    return row?.first == null ? null : Math.max(Number(row.first), lookedAt) + SSH_ENGINE_STOP_OBSERVE_INTERVAL_MS;
  };
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.sshEngineStops, {
    retryMs: SSH_ENGINE_STOP_OBSERVE_INTERVAL_MS / 2,
    canRun,
    run: async () => {
      const due = await next();
      if (due === null || due > Date.now()) return;
      await observeAwaitedSshEngineStops(db);
      lookedAt = Date.now();
    },
    next,
  });
}
