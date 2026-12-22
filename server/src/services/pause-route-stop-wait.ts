// STUDIO-0159: the pause route answers within a bound. The pause itself is committed before the
// route stops the agent's runs, and the stop opens no transaction while a process or an adapter
// settles (run-control.ts commits its fences first). A stop that outlasts the bound goes on in the
// background, counted as server work; the lifecycle worker concludes the pause once it is proven.
import { logger } from "../middleware/logger.js";
import { trackIdleWork } from "./task-admission.js";

export const PAUSE_ROUTE_STOP_WAIT_MS = 10_000;

/** The bound, from PAPERCLIP_PAUSE_ROUTE_STOP_WAIT_MS when it is a whole number of milliseconds. */
export function pauseRouteStopWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PAPERCLIP_PAUSE_ROUTE_STOP_WAIT_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return PAUSE_ROUTE_STOP_WAIT_MS;
  return Number(raw);
}

/**
 * Waits for the stop of a paused agent's runs, at most `waitMs`. A failure within the bound is
 * thrown as before; a stop still running at the bound is left to finish and its failure is logged.
 */
export async function awaitPauseStopWithin(
  stop: Promise<unknown>,
  waitMs: number,
  context: { agentId: string },
  onLateFailure: (error: unknown) => void = error =>
    logger.warn({ err: error, agentId: context.agentId }, "The stop of a paused agent's runs failed after the pause route answered"),
): Promise<{ stopPending: boolean }> {
  const tracked = trackIdleWork(stop);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    tracked.then(() => ({ settled: true as const }), (error: unknown) => ({ settled: true as const, error, failed: true })),
    new Promise<{ settled: false }>(resolve => { timer = setTimeout(() => resolve({ settled: false }), waitMs); }),
  ]).finally(() => clearTimeout(timer));
  if (outcome.settled) {
    if ("failed" in outcome) throw outcome.error;
    return { stopPending: false };
  }
  tracked.catch(onLateFailure);
  logger.info({ agentId: context.agentId, waitMs }, "The pause route answered while the agent's runs are still stopping");
  return { stopPending: true };
}
