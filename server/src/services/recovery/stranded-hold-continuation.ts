import { continuesAutomatically, isSetupFailureBeforeProviderWork } from "../continuation-cause.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE } from "../environment-provider-unavailable-error.js";
import { STALE_BLOCK_MS } from "./assigned-work-invariant.js";

export const STRANDED_CONTINUATION_MAX_AGE_MS = 24 * 60 * 60_000;
/**
 * A task blocked by a setup failure before any provider work never started,
 * so continuing it days later repeats nothing: it stays eligible for as long
 * as the sweep continues blocks at all (STALE_BLOCK_MS), so tasks blocked
 * before a release that fixed the cause continue after its deploy.
 */
export const STRANDED_PRE_PROVIDER_SETUP_MAX_AGE_MS = STALE_BLOCK_MS;
export const STRANDED_KIND = "stranded_assigned_issue";

export type StrandedHoldRun = {
  agentId: string;
  status: string;
  errorCode: string | null;
  error: string | null;
  finishedAt: Date | null;
  executionRecovery: { kind?: unknown; providerWorkStarted?: unknown } | null;
  /** `resultJson.providerFailure.provider` of the run. */
  providerFailureProvider?: string | null;
  retryOfRunId?: string | null;
  scheduledRetryReason?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
  runnerProfileJson?: unknown;
};

/** When a hold on this run grows too old for the server to continue it. */
export function strandedHoldAgesOutAt(run: Pick<StrandedHoldRun, "errorCode" | "executionRecovery" | "finishedAt">): Date | null {
  if (!run.finishedAt) return null;
  const maxAge = isSetupFailureBeforeProviderWork({ errorCode: run.errorCode, resultJson: { executionRecovery: run.executionRecovery } })
    ? STRANDED_PRE_PROVIDER_SETUP_MAX_AGE_MS : STRANDED_CONTINUATION_MAX_AGE_MS;
  return new Date(run.finishedAt.getTime() + maxAge);
}

export function strandedHoldContinuesAutomatically(
  hold: { kind: string; ownerType: string },
  run: StrandedHoldRun | null,
  assigneeAgentId: string | null,
  now: Date,
): boolean {
  if (hold.kind !== STRANDED_KIND || hold.ownerType !== "board") return false;
  if (!run || !assigneeAgentId || run.agentId !== assigneeAgentId || !run.finishedAt) return false;
  if (now.getTime() > strandedHoldAgesOutAt(run)!.getTime()) return false;
  return strandedRunCauseIsTemporary(run);
}

export function strandedRunCauseIsTemporary(
  run: Pick<StrandedHoldRun, "status" | "errorCode" | "error" | "executionRecovery" | "retryOfRunId" | "scheduledRetryReason"
    | "contextSnapshot" | "runnerProfileJson" | "providerFailureProvider">,
): boolean {
  // Studio (STUDIO-0079): the 12-hour wait for this machine is spent. A continuation would only fail on the same lease
  // and block the task again: the Board action stays until a person's Retry, as the end of any provider wait does.
  if (run.errorCode === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE && run.providerFailureProvider === "ssh") return false;
  return continuesAutomatically({ status: run.status, errorCode: run.errorCode, error: run.error,
    retryOfRunId: run.retryOfRunId ?? null, scheduledRetryReason: run.scheduledRetryReason ?? null,
    contextSnapshot: run.contextSnapshot ?? null, runnerProfileJson: run.runnerProfileJson,
    resultJson: { executionRecovery: run.executionRecovery } });
}
