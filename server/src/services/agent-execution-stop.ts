import { readProcessStartedAt } from "./hot-restart.js";
import { readLeaseReleaseDeferral } from "./environment-lease-release-deferral.js";
import { runUsedConversationAdapter } from "./conversation-continuation.js";
import os from "node:os";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { agents, environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasNativeLocalProcessStop, PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "./native-local-process-stop.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";
import { isPreDispatchCancellation, markSettledStopsBeforeProcessLaunch, markStopsBeforeDispatchGate, PRE_DISPATCH_CANCELLATION_KEY } from "./pre-dispatch-cancellation.js";
import { engineObservedAlive, engineStopProvenNowOrSoon, pauseCutEngineStopUnproven } from "./provider-stop-proof.js";
import { adapterExecutionControls } from "./adapter-execution-control.js";
import { settlePreDispatchCancellationHolds } from "./legacy-execution-recovery.js";
import { logger } from "../middleware/logger.js";

// STUDIO-0068: the stop proof reads every run the agents ever had. Production, 18 Nov 2026: with whole rows
// (result_json, usage_json, context_snapshot...) the runs of one long-lived role were 864 MB compressed in the
// database; four pausing roles were read at once, twice each, every 2 s, and the server died of heap exhaustion at
// every start. Only the columns the proof reads are selected. Of result_json, two short fragments are extracted
// in SQL: the pre-dispatch marker (isPreDispatchCancellation reads `version` and `providerWorkStarted`) and
// `executionCancellation.state`. Every run is still read, whatever its status: the proof is about finished runs.
// The whole row of ONE run is read only where a helper needs it (readWholeRun below).
const stopProofRunColumns = {
  id: heartbeatRuns.id,
  companyId: heartbeatRuns.companyId,
  agentId: heartbeatRuns.agentId,
  updatedAt: heartbeatRuns.updatedAt,
  status: heartbeatRuns.status,
  runtimeMode: heartbeatRuns.runtimeMode,
  executionStage: heartbeatRuns.executionStage,
  startedAt: heartbeatRuns.startedAt,
  finishedAt: heartbeatRuns.finishedAt,
  processPid: heartbeatRuns.processPid,
  processGroupId: heartbeatRuns.processGroupId,
  processStartedAt: heartbeatRuns.processStartedAt,
  controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt,
  resultJson: sql<Record<string, unknown> | null>`case when ${heartbeatRuns.resultJson} is null then null else jsonb_build_object(
    ${PRE_DISPATCH_CANCELLATION_KEY}::text, jsonb_build_object(
      'version', ${heartbeatRuns.resultJson}->${PRE_DISPATCH_CANCELLATION_KEY}::text->'version',
      'providerWorkStarted', ${heartbeatRuns.resultJson}->${PRE_DISPATCH_CANCELLATION_KEY}::text->'providerWorkStarted'),
    'executionCancellation', jsonb_build_object(
      'state', ${heartbeatRuns.resultJson}->'executionCancellation'->'state')) end`,
};
type StopProofRun = Pick<typeof heartbeatRuns.$inferSelect, Exclude<keyof typeof stopProofRunColumns, "resultJson">>
  & { resultJson: Record<string, unknown> | null };

// STUDIO-0043, pause only: a cancelled run that executed over the built-in
// `ssh` environment driver gets no remote termination receipt (the driver has
// none; the remote command stops only when its local ssh client dies). For the
// stop proof of a PAUSE, such a run counts as stopped once its local ssh client
// is proven gone, its leases are released, and this delay has passed since the
// run finished. 10 min: the adapters keep the callback bridge of an unproven
// stop for at most 10 min (ORPHANED_BRIDGE_STOP_MAX_DELAY_MS), and close it at
// once on cancellation, so a remote command that outlived its client has no
// route back to the server by then; it also leaves time for the command to die
// on its closed stdin and output. Residual risk: a remote command that ignores
// both and keeps running on the worker. Termination and cleanup keep the
// receipt requirement.
export const SSH_CLIENT_STOP_PAUSE_PROOF_DELAY_MS = 10 * 60_000;

export type AgentExecutionStopOptions = {
  /** The stop proof of a pause (lifecycle `pausing`), which accepts the bounded ssh client rule. */
  pauseStop?: boolean;
  now?: Date;
};

function absent(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/**
 * STUDIO-0043: the stop proof a PAUSE accepts for a cancelled legacy run that executed over the built-in `ssh`
 * environment driver, which gives no remote termination receipt: the run finished more than
 * SSH_CLIENT_STOP_PAUSE_PROOF_DELAY_MS ago, every lease is an ssh lease released without a failed cleanup, and the
 * local ssh client is recorded and proven gone. STUDIO-0073: exported, because a person's continuation of a run
 * that a pause cut accepts the same proof (explicit-native-continuation.ts).
 */
export async function sshClientStopProvesPause(
  run: Pick<typeof heartbeatRuns.$inferSelect, "runtimeMode" | "finishedAt" | "processPid" | "processStartedAt" | "processGroupId">,
  runLeases: Pick<typeof environmentLeases.$inferSelect, "provider" | "releasedAt" | "status" | "cleanupStatus">[], at: Date,
) {
  if (run.runtimeMode !== "legacy" || !run.finishedAt ||
      at.getTime() - run.finishedAt.getTime() < SSH_CLIENT_STOP_PAUSE_PROOF_DELAY_MS) return false;
  if (!sshLeasesReleased(runLeases)) return false;
  return sshClientProvenGone(run);
}

type SshStopLease = Pick<typeof environmentLeases.$inferSelect, "provider" | "releasedAt" | "status" | "cleanupStatus">;

/** Every lease is an ssh lease released without a failed cleanup. */
function sshLeasesReleased(runLeases: SshStopLease[]) {
  return runLeases.every(lease => lease.provider === "ssh" && lease.releasedAt &&
    ["released", "expired"].includes(lease.status) && lease.cleanupStatus !== "failed");
}

/**
 * STUDIO-0156: the stop proof a person's continuation accepts for a legacy run a pause cut BEFORE any process was
 * launched over its ssh lease: the run carries the pre-dispatch marker (pre-dispatch-cancellation.ts: no process
 * identity, no session, no execution-start event once its adapter settled), and every lease is an ssh lease released
 * without a failed cleanup. No local ssh client was ever started, so the ssh client rule above, which needs a recorded
 * client proven gone, can never conclude; and no remote command was ever sent on the lease. The pause itself already
 * accepts such a run (cancelledBeforeDispatch below). No delay: there is no client whose remote command could outlive it.
 * Production, 9 Dec 2026 (TR-5803): run c987c43f of the Infra Manager, cut at execution start by the pause of the
 * maintenance window after its ssh lease was taken, kept the Board's Retry waiting on `remote_cleanup` for ever.
 */
export function pauseCutBeforeLaunchProvesStop(
  run: Parameters<typeof isPreDispatchCancellation>[0], runLeases: SshStopLease[],
) {
  return isPreDispatchCancellation(run) && runLeases.length > 0 && sshLeasesReleased(runLeases);
}

/** The local ssh client must be recorded and proven gone (absent, or its pid now belongs to another program), with
 * its own process group empty. */
async function sshClientProvenGone(run: Pick<typeof heartbeatRuns.$inferSelect, "processPid" | "processStartedAt" | "processGroupId">) {
  if (!run.processPid) return false;
  let clientAlive = !absent(run.processPid);
  if (clientAlive && run.processStartedAt) {
    const observed = await readProcessStartedAt(run.processPid).catch(() => null);
    if (observed && new Date(observed).getTime() !== run.processStartedAt.getTime()) clientAlive = false;
  }
  if (clientAlive) return false;
  if (run.processGroupId && run.processGroupId !== run.processPid && !absent(-run.processGroupId)) return false;
  return true;
}

/** STUDIO-0154: how long a running ssh run must have been silent before the loss of its local ssh client releases it. */
export const SSH_CLIENT_LOSS_RECOVERY_SILENCE_MS = SSH_CLIENT_STOP_PAUSE_PROOF_DELAY_MS;

/**
 * STUDIO-0154: the process proof the restart recovery accepts for a RUNNING legacy run that executes over the built-in
 * `ssh` environment driver. Such a run records the pid of the local ssh client, stamped `remote`, so the shared owner
 * prover answers `unprovable` (different_process_space) for ever, and the run stayed `process_detached` until a person
 * stopped it.
 *
 * Production, 9 Dec 2026: the server was killed (out of memory) at 06:55 and the stop of its service killed every ssh
 * client of its control group. A Game Integrator run stayed `process_detached` from 06:56 until a manual stop at 08:07,
 * and its task waited on it.
 *
 * Accepted only when: every lease of the run is an ssh lease (at least one), the launch event binds the recorded pid to
 * THIS host (remote target, same hostname, pid, group and start), that local ssh client is proven gone, and the run has
 * written nothing for SSH_CLIENT_LOSS_RECOVERY_SILENCE_MS. The remote engine lost its pipes with the client; the
 * silence is the margin that it has stopped writing. The normal process loss path then settles and resumes the run.
 */
export async function sshClientLossProvesRecovery(db: Db,
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "runtimeMode" | "processPid" | "processGroupId"
    | "processStartedAt" | "lastOutputAt">, at: Date) {
  if (run.runtimeMode !== "legacy" || !run.processPid || !run.processStartedAt) return false;
  const quietSince = run.lastOutputAt && run.lastOutputAt > run.processStartedAt ? run.lastOutputAt : run.processStartedAt;
  if (at.getTime() - quietSince.getTime() < SSH_CLIENT_LOSS_RECOVERY_SILENCE_MS) return false;
  const runLeases = await db.select({ provider: environmentLeases.provider }).from(environmentLeases)
    .where(and(eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id)));
  if (!runLeases.length || !runLeases.every(lease => lease.provider === "ssh")) return false;
  const [identity] = await db.select({ eventType: heartbeatRunEvents.eventType, payload: heartbeatRunEvents.payload })
    .from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
      inArray(heartbeatRunEvents.eventType, [PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED]),
      isNull(heartbeatRunEvents.sourceEventId),
    )).orderBy(desc(heartbeatRunEvents.seq)).limit(1);
  const recorded = identity?.payload as Record<string, unknown> | null | undefined;
  if (identity?.eventType !== PROCESS_IDENTITY_RECORDED || recorded?.targetKind !== "remote" ||
      recorded.hostname !== os.hostname() || recorded.processPid !== run.processPid ||
      (recorded.processGroupId ?? null) !== (run.processGroupId ?? null) ||
      recorded.processStartedAt !== run.processStartedAt.toISOString()) return false;
  return sshClientProvenGone(run);
}

/**
 * STUDIO-0130: a steered run THIS pause cut, whose engine stop is not proven, concludes the pause at once when nothing
 * of it is still live: every lease released without a failed cleanup, no adapter execution of it still running here,
 * no recorded ssh client (or group) still alive, and no observation of its machine that saw something of it alive.
 *
 * Production, 2 Dec 2026 (two windows): the CTO and the Quality Manager stayed `pausing` about ten minutes, holds
 * manual and no live run, until the ssh client rule (STUDIO-0043) accepted the steering link's absence; only then was
 * the run marked (STUDIO-0097: the next run of its task opens a new conversation in a new folder). The mark is what
 * protects the work when the engine's stop is not proven, not the ten minutes: the pause now marks the run at once
 * (agent-lifecycle-driver.ts, markEngineStopsUnprovenAtPause) and completes. What is still live keeps holding, as before.
 * A person's continuation of such a run accepts the same (explicit-native-continuation.ts), once the run is marked.
 * The caller checks that the pause cut the run (its own bound).
 */
export async function steeredPauseCutConcludesUnproven(db: Db,
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "processPid" | "processGroupId" | "processStartedAt">,
  runLeases: Pick<typeof environmentLeases.$inferSelect, "releasedAt" | "status" | "cleanupStatus">[]) {
  if (!runLeases.every(lease => lease.releasedAt && ["released", "expired"].includes(lease.status) && lease.cleanupStatus !== "failed")) return false;
  if (adapterExecutionControls.has(run.id)) return false;
  if (run.processPid && !absent(run.processPid)) {
    // Alive under the recorded number, unless that number now belongs to a program born later.
    const observed = run.processStartedAt ? await readProcessStartedAt(run.processPid).catch(() => null) : null;
    if (!observed || new Date(observed).getTime() === run.processStartedAt!.getTime()) return false;
  }
  if (run.processGroupId && run.processGroupId !== run.processPid && !absent(-run.processGroupId)) return false;
  if (!await pauseCutEngineStopUnproven(db, { companyId: run.companyId, runId: run.id })) return false;
  return !await engineObservedAlive(db, run.companyId, run.id);
}

/** Cancellation changes admission. Process and lease evidence controls cleanup. */
export async function agentExecutionsHaveStopped(db: Db, agentIds: string[], options: AgentExecutionStopOptions = {}) {
  return (await agentExecutionStopBlocker(db, agentIds, options)) === null;
}

export async function agentExecutionStopBlocker(db: Db, agentIds: string[], options: AgentExecutionStopOptions = {}): Promise<string | null> {
  if (!agentIds.length) return null;
  // STUDIO-0053: a pause also records the stop of runs that settled without any process after the stop wait
  // timed out, or across a server restart.
  // STUDIO-0159: and, at once, of the runs it cut before the dispatch gate (still preparing, never handed off).
  if (options.pauseStop && (await markStopsBeforeDispatchGate(db, { agentIds }, options.now ?? new Date())
      + await markSettledStopsBeforeProcessLaunch(db, agentIds, options.now ?? new Date()))) {
    // STUDIO-0158: the legacy holds made for those runs before the marker are settled with it.
    await settlePreDispatchCancellationHolds(db, { agentIds }).catch((error: unknown) => {
      logger.warn({ err: error, agentIds }, "Could not settle the holds of runs stopped before process launch");
    });
  }
  const runs: StopProofRun[] = await db.select(stopProofRunColumns).from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  // One whole row at a time, for the helpers that read more of a run than the proof itself does.
  const readWholeRun = async (runId: string) =>
    (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0] ?? null;
  const runIds = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const leases = await db.select().from(environmentLeases).where(or(
    inArray(environmentLeases.heartbeatRunId, runIds),
    inArray(sql`${environmentLeases.metadata}->>'agentId'`, agentIds),
  ));
  const deferred = leases.find(lease => lease.status === "active" && readLeaseReleaseDeferral(lease.metadata));
  if (deferred) return `environment_lease_release_deferred:${readLeaseReleaseDeferral(deferred.metadata)!.reason}`;
  if (leases.some(lease => (!lease.releasedAt && !(lease.status === "retained" && lease.cleanupStatus === "success")) || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return "environment_lease_unreleased";
  const coordinators = await db.select().from(nativeRunFinalizations)
    .where(inArray(nativeRunFinalizations.runId, runIds));
  const now = options.now ?? new Date();
  // STUDIO-0097: when each agent's current pause began (the bound markEngineStopsUnprovenAtPause reads too).
  const pausedAtOf = new Map(options.pauseStop
    ? (await db.select({ id: agents.id, pausedAt: agents.pausedAt }).from(agents).where(inArray(agents.id, agentIds)))
      .map(row => [row.id, row.pausedAt] as const)
    : []);
  const cutByThisPause = (run: StopProofRun) => {
    const pausedAt = pausedAtOf.get(run.agentId);
    const ended = run.finishedAt ?? run.updatedAt;
    return Boolean(pausedAt && ended && ended.getTime() >= pausedAt.getTime());
  };
  // STUDIO-0125: production, 30 Nov 2026, 18:56-19:00 UTC. After a pause of all roles and a resume, the Quality
  // Manager stayed `pausing` (every resume answered `resumeDeferred`): one of its OLD runs, cancelled by an earlier
  // pause on an ssh lease without a termination receipt and without a recorded ssh client, could never meet the ssh
  // client rule above, and it held every later pause. The stop proof of a pause is now asked only of the runs this
  // pause cut and of what still lives: a run that was already terminal when this pause began (`paused_at`, written
  // when the agent enters `pausing`, before the pause cancels anything; the bound cutByThisPause reads) is not asked
  // for a proof of absence (receipt, ssh client rule, engine observation, startup or acknowledgement proofs). What
  // still lives keeps holding the pause, whatever run it belongs to: a run not terminal, a live controller lease, a
  // lease not released (above), a finalization owner, a recorded local process (or ssh client) still alive.
  // Without a known `paused_at` every run is read as before.
  const endedBeforeThisPause = (run: StopProofRun) => {
    const pausedAt = pausedAtOf.get(run.agentId);
    const ended = run.finishedAt ?? run.updatedAt;
    return Boolean(pausedAt && ended && ended.getTime() < pausedAt.getTime());
  };
  const abandoned = coordinators.filter(row => row.leaseOwner);
  if (abandoned.some(row => !row.leaseExpiresAt || row.leaseExpiresAt > now || row.resultId ||
      runs.find(run => run.id === row.runId)?.status !== "cancelled")) return "native_finalization_owned";
  for (const coordinator of abandoned) {
    if (!coordinator.controllerPid || absent(coordinator.controllerPid)) continue;
    const observed = await readProcessStartedAt(coordinator.controllerPid).catch(() => null);
    if (!observed || !coordinator.controllerProcessStartedAt ||
        new Date(observed).getTime() === coordinator.controllerProcessStartedAt.getTime()) return "native_controller_alive";
  }
  for (const run of runs) {
    if (!["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(run.status)) return "run_not_terminal";
    if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > new Date()) return "run_controller_lease_held";
    const runLeases = leases.filter(lease => lease.heartbeatRunId === run.id);
    // STUDIO-0043: cancelled by the server before its adapter was entered, so
    // no process ran and no remote command was sent on its lease.
    const cancelledBeforeDispatch = isPreDispatchCancellation(run);
    // STUDIO-0125: a run that ended before this pause began; only its live process is read below.
    const earlierRun = options.pauseStop === true && endedBeforeThisPause(run);
    if (!earlierRun && runLeases.some(lease => lease.provider && lease.provider !== "local")) {
      // STUDIO-0097: a pause also concludes on the proof of the engine's stop: the server's own observation of the
      // machine (provider-stop-proof.ts), asked here for a steered run the pause cut, without the delay of the ssh
      // client rule: every lease is released (above). The observation goes on in the background when it does not
      // answer at once; the next reading of this state finds what it proved.
      // Without that proof the ssh client rule still concludes the pause, as before: the link's absence then proves
      // nothing of the engine, and the run is marked when the pause concludes (agent-lifecycle-driver.ts).
      // The ssh client rule is read first: it asks the machine nothing. And the machine is asked only of a run THIS
      // pause cut: a run an earlier pause cut is never observed again here (each observation is an ssh connection to
      // the role's account; the account's service manager it starts would be seen, born since the engine, by the
      // observation of this pause's run that follows it).
      // STUDIO-0130: without the proof, a steered run this pause cut no longer waits for the ssh client rule's ten
      // minutes when nothing of it is still live: it is marked when the pause concludes, at once.
      if (run.status === "cancelled" && !cancelledBeforeDispatch && !runLeases.every(hasRemoteTerminationReceipt) &&
          !(options.pauseStop && (await sshClientStopProvesPause(run, runLeases, now)
            || (cutByThisPause(run) && (await engineStopProvenNowOrSoon(db, { companyId: run.companyId, runId: run.id })
              || await steeredPauseCutConcludesUnproven(db, run, runLeases)))))) return "remote_stop_unconfirmed";
      continue;
    }
    let processAlive = Boolean(run.processPid && !absent(run.processPid));
    let groupAlive = Boolean(run.processGroupId && !absent(-run.processGroupId));
    if (processAlive && run.processStartedAt) {
      const observed = await readProcessStartedAt(run.processPid!).catch(() => null);
      if (observed && new Date(observed).getTime() !== run.processStartedAt.getTime()) {
        processAlive = false;
        if (run.processGroupId === run.processPid) groupAlive = false;
      }
    }
    if (processAlive || groupAlive) return "run_process_alive";
    if (earlierRun || run.status !== "cancelled" || !run.startedAt) continue;
    if (run.runtimeMode === "native" && !run.processPid && !run.processGroupId &&
        !await hasNativeLocalProcessStop(db, run.companyId, run.id)) {
      const whole = await readWholeRun(run.id);
      // A run that is gone cannot be proven stopped here: the proof is asked again.
      if (!whole || !await isCancelledNativeStartup(db, whole, coordinators.find(row => row.runId === run.id))) return "native_stop_unproven";
    }
    if (run.runtimeMode === "legacy" && !run.processPid && !run.processGroupId && !cancelledBeforeDispatch &&
        (run.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state !== "acknowledged") {
      const whole = await readWholeRun(run.id);
      if (!whole) return "legacy_stop_unproven";
      if (!(run.executionStage === "settled" && !await runUsedConversationAdapter(db, whole)) &&
          !await isCancelledNativeStartup(db, whole, coordinators.find(row => row.runId === run.id))) return "legacy_stop_unproven";
    }
  }
  // Release an expired owner only after its cancelled execution has stop proof.
  for (const coordinator of abandoned) {
    const [cleared] = await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(nativeRunFinalizations.runId, coordinator.runId),
        eq(nativeRunFinalizations.leaseOwner, coordinator.leaseOwner!),
        sql`date_trunc('milliseconds', ${nativeRunFinalizations.leaseExpiresAt}) = ${coordinator.leaseExpiresAt!.toISOString()}::timestamptz`,
        eq(nativeRunFinalizations.controllerGeneration, coordinator.controllerGeneration),
        eq(nativeRunFinalizations.phase, coordinator.phase), isNull(nativeRunFinalizations.resultId)))
      .returning({ runId: nativeRunFinalizations.runId });
    if (!cleared) return "native_finalization_release_raced";
  }
  return null;
}
