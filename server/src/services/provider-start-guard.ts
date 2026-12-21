import type { AdapterExecutionContext, AdapterInvocationMeta } from "@paperclipai/adapter-utils";
import { heartbeatRunEvents, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { isHeartbeatRunTerminalStatus } from "./heartbeat/run-lifecycle.js";
import { LegacyControllerLeaseLostError } from "./legacy-controller-lease.js";

/**
 * STUDIO-0162: a run that was cancelled while its adapter was still preparing
 * must not start its provider. The invocation announcement (`adapter.invoke`)
 * is the last host callback every adapter awaits before it spawns its engine.
 */
export class ProviderStartRefusedError extends Error {
  readonly code = "provider_start_refused";
  constructor(readonly runId: string, readonly runStatus: string | null) {
    super("Run stopped before provider startup");
    this.name = "ProviderStartRefusedError";
  }
}

export function isProviderStartRefusedError(error: unknown): error is ProviderStartRefusedError {
  return error instanceof ProviderStartRefusedError;
}

/**
 * STUDIO-0162: the run's status when `error` is the expected end of a run stopped while its adapter prepared, before
 * its provider started; null for any other error.
 *
 * The guard below refuses the announcement by itself when another process stopped the run. When this process stopped
 * it, the official preparation abort (#23752) aborts the run's signal as soon as the run is written `cancelled`, and
 * what the adapter throws is that abort reason. It is the same end: the run is already cancelled, the error is the
 * reason itself, and no invocation was announced. A lost controller lease aborts the same signal, but nobody asked
 * for that stop: it stays a failure.
 */
export async function readStopBeforeProviderStart(db: Db, input: {
  companyId: string; runId: string; error: unknown; signal: AbortSignal;
}): Promise<{ runStatus: string | null } | null> {
  const { companyId, runId, error, signal } = input;
  if (isProviderStartRefusedError(error)) return { runStatus: error.runStatus };
  if (!signal.aborted || error !== signal.reason || error instanceof LegacyControllerLeaseLostError) return null;
  const [run] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
  if (run?.status !== "cancelled") return null;
  const [invoked] = await db.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
    eq(heartbeatRunEvents.companyId, companyId), eq(heartbeatRunEvents.runId, runId),
    eq(heartbeatRunEvents.eventType, "adapter.invoke"))).limit(1);
  return invoked ? null : { runStatus: run.status };
}

/**
 * Wraps the adapter's invocation announcement. While the host knows no
 * provider of this run has started (no live process and no registered
 * adapter control), the announcement first checks that the run is still
 * wanted: a host signal already aborted is thrown as is, and a run already
 * terminal (cancelled by a pause, a board stop, a reassignment) aborts the
 * signal and refuses the start. The announcement is then not recorded and
 * the adapter unwinds through its own cleanup before any spawn.
 *
 * Adapters that registered their own stop control, and any announcement made
 * while a provider process is live, keep their existing stop path.
 */
export function guardProviderStartAnnouncement(input: {
  runId: string;
  controller: AbortController;
  onMeta: AdapterExecutionContext["onMeta"];
  readRunStatus: () => Promise<string | null>;
  providerOwned: () => boolean;
}): (meta: AdapterInvocationMeta) => Promise<void> {
  return async (meta) => {
    if (!input.providerOwned()) {
      input.controller.signal.throwIfAborted();
      const status = await input.readRunStatus();
      if (status === null || isHeartbeatRunTerminalStatus(status)) {
        const refused = new ProviderStartRefusedError(input.runId, status);
        if (!input.controller.signal.aborted) input.controller.abort(refused);
        throw refused;
      }
      input.controller.signal.throwIfAborted();
    }
    await input.onMeta?.(meta);
  };
}
