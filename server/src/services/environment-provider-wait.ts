// Studio (STUDIO-0079): defined with the other preparation waits, which carry an answered question and a person's Retry.
import { ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON } from "../modules/run-dispatch/domain/wake-context.js";

export { ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON };

export const ENVIRONMENT_PROVIDER_WAIT = {
  delaysMs: [60_000, 2 * 60_000, 5 * 60_000],
  ceilingMs: 30 * 60_000,
  maxAttempts: 12,
  parkedRecheckMs: 30_000,
  probeStartGraceMs: 60_000,
  probeRunningBoundMs: 10 * 60_000,
  wakeReason: "transient_failure_retry",
} as const;

// Studio (STUDIO-0079): the machines of an `ssh` environment are reached over the office link, whose cuts last
// hours (TR-2093, 20 Nov 2026: from 03:26 to 07:04). Their wait lasts 12 h, the bound of a machine wait
// (recovery/adapter-declared-wait.ts), with enough attempts for all of it at the longest delay, so the ceiling
// ends the wait and not the count. The wait starts at the first failed lease (heartbeat/retries.ts), so its delays
// start as short as the fast retries it stands in for. Every other provider keeps the wait above.
const SSH_ENVIRONMENT_PROVIDER_WAIT_CEILING_MS = 12 * 60 * 60_000;
const SSH_ENVIRONMENT_PROVIDER_WAIT_DELAYS_MS = [30_000, 60_000, 2 * 60_000, 4 * 60_000, 5 * 60_000] as const;
export const SSH_ENVIRONMENT_PROVIDER_WAIT = {
  delaysMs: SSH_ENVIRONMENT_PROVIDER_WAIT_DELAYS_MS,
  ceilingMs: SSH_ENVIRONMENT_PROVIDER_WAIT_CEILING_MS,
  maxAttempts: Math.ceil(SSH_ENVIRONMENT_PROVIDER_WAIT_CEILING_MS / SSH_ENVIRONMENT_PROVIDER_WAIT_DELAYS_MS[SSH_ENVIRONMENT_PROVIDER_WAIT_DELAYS_MS.length - 1]!)
    + SSH_ENVIRONMENT_PROVIDER_WAIT_DELAYS_MS.length,
} as const;

export const ENVIRONMENT_PROVIDER_WAIT_KEY = "environmentProviderWait";

/** `ceilingMs` is saved only when it differs from the official ceiling (an `ssh` environment), so parked waiters read it too. */
export type EnvironmentProviderWait = { environmentId: string; environmentName: string | null; waitingSince: string; ceilingMs?: number };

type WaitRun = {
  errorCode?: string | null;
  scheduledRetryReason?: string | null;
  scheduledRetryAttempt?: number | null;
  contextSnapshot?: Record<string, unknown> | null;
  resultJson?: Record<string, unknown> | null;
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readEnvironmentProviderWait(contextSnapshot: unknown): EnvironmentProviderWait | null {
  const wait = record(record(contextSnapshot)[ENVIRONMENT_PROVIDER_WAIT_KEY]);
  const { environmentId, environmentName, waitingSince, ceilingMs } = wait;
  if (typeof environmentId !== "string" || !UUID.test(environmentId)) return null;
  if (typeof waitingSince !== "string" || !Number.isFinite(Date.parse(waitingSince))) return null;
  return { environmentId, environmentName: typeof environmentName === "string" && environmentName.trim() ? environmentName : null,
    waitingSince,
    ...(ceilingMs === SSH_ENVIRONMENT_PROVIDER_WAIT.ceilingMs ? { ceilingMs } : {}) };
}

/** How long this wait lasts: 12 h for an `ssh` environment (Studio, STUDIO-0079), the official ceiling otherwise. */
export function environmentProviderWaitCeilingMs(wait: Pick<EnvironmentProviderWait, "ceilingMs">): number {
  return wait.ceilingMs ?? ENVIRONMENT_PROVIDER_WAIT.ceilingMs;
}

/** Studio (STUDIO-0079): the lease that failed was that of an `ssh` environment (the provider is the environment's driver). */
export function isSshEnvironmentProviderFailure(run: Pick<WaitRun, "resultJson">): boolean {
  return record(record(run.resultJson).providerFailure).provider === "ssh";
}

/** The ceiling of the wait, as the texts that announce it say it. */
export function environmentProviderWaitCeilingText(provider: string | null | undefined): string {
  return provider === "ssh" ? "12 hours" : "30 minutes";
}

function failedEnvironment(run: WaitRun): { environmentId: string; environmentName: string | null } | null {
  const provider = record(record(run.resultJson).environmentProvider);
  if (typeof provider.environmentId !== "string" || !UUID.test(provider.environmentId)) return null;
  return { environmentId: provider.environmentId,
    environmentName: typeof provider.environmentName === "string" && provider.environmentName.trim() ? provider.environmentName : null };
}

/** `outageStartedAt`: when the outage of a run without a saved wait began, for an `ssh` one (heartbeat/ssh-lease-outage-start.ts). */
export function environmentProviderWaitFor(run: WaitRun, now: Date, outageStartedAt: Date = now): EnvironmentProviderWait | null {
  const environment = failedEnvironment(run);
  if (!environment) return null;
  const saved = run.scheduledRetryReason === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON
    ? readEnvironmentProviderWait(run.contextSnapshot) : null;
  const waitingSince = saved && saved.environmentId === environment.environmentId ? saved.waitingSince : outageStartedAt.toISOString();
  return { ...environment, waitingSince,
    ...(isSshEnvironmentProviderFailure(run) ? { ceilingMs: SSH_ENVIRONMENT_PROVIDER_WAIT.ceilingMs } : {}) };
}

export function environmentProviderWaitRetry(run: WaitRun, now: Date, outageStartedAt?: Date) {
  const wait = environmentProviderWaitFor(run, now, outageStartedAt);
  if (!wait) return null;
  const consumed = run.scheduledRetryReason === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON ? run.scheduledRetryAttempt ?? 0 : 0;
  const remainingMs = Date.parse(wait.waitingSince) + environmentProviderWaitCeilingMs(wait) - now.getTime();
  const { delaysMs: delays, maxAttempts } = wait.ceilingMs === undefined ? ENVIRONMENT_PROVIDER_WAIT : SSH_ENVIRONMENT_PROVIDER_WAIT;
  const delayMs = Math.min(delays[Math.min(consumed, delays.length - 1)]!, Math.max(0, remainingMs));
  return {
    retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
    wakeReason: ENVIRONMENT_PROVIDER_WAIT.wakeReason,
    maxAttempts: remainingMs > 0 ? maxAttempts : consumed,
    delayMs,
  };
}

export function environmentProviderWaitMessage(environmentName: string | null): string {
  const name = environmentName?.trim() ? `"${environmentName.trim()}"` : "the sandbox provider";
  return `Waiting for ${name} to come back. Paperclip continues this task automatically when it does.`;
}
