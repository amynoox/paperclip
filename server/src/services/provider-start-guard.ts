import type { AdapterExecutionContext, AdapterInvocationMeta } from "@paperclipai/adapter-utils";
import { isHeartbeatRunTerminalStatus } from "./heartbeat/run-lifecycle.js";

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
