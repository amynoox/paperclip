import type { IssueListPhase } from "./issues.js";

// Closed, content-free phase names for `GET /companies/:companyId/issues`.
// They feed a response header (inspectable by the caller) and one log line per
// computed list; no phase carries a query value, a title, or a body.
export type IssueListRoutePhase =
  | "access" | "list" | "actor_filter" | "relation_redaction" | "interruptions"
  | "handoffs_recovery" | "recovery_revalidation" | "execution_holds"
  | `list_${IssueListPhase}`;

export type IssueListPhaseDurations = ReadonlyArray<readonly [IssueListRoutePhase, number]>;

export type IssueListPhaseTimer = <T>(phase: IssueListRoutePhase, read: () => Promise<T>) => Promise<T>;

export const untimedIssueListRoutePhase: IssueListPhaseTimer = (_phase, read) => read();

/** A list taking at least this long is logged at info level, below it at debug. */
export const ISSUE_LIST_SLOW_LOG_MS = 1_000;

export function createIssueListTiming() {
  const start = performance.now();
  const durations = new Map<IssueListRoutePhase, number>();
  const time: IssueListPhaseTimer = async (phase, read) => {
    const phaseStart = performance.now();
    try {
      return await read();
    } finally {
      // A phase that runs more than once (batched reads) accumulates.
      durations.set(phase, (durations.get(phase) ?? 0) + performance.now() - phaseStart);
    }
  };
  const merged = (shared: IssueListPhaseDurations = []): IssueListPhaseDurations => {
    const reported = new Map(shared);
    for (const [phase, duration] of durations) reported.set(phase, duration);
    return [...reported];
  };
  return {
    time,
    /** Adapts the timer to the issue service's internal phases under a `list_` prefix. */
    listPhases: <T>(phase: IssueListPhase, read: () => Promise<T>) => time(`list_${phase}`, read),
    elapsedMs: () => performance.now() - start,
    /** Completed phase durations, to share with requests that reuse this read. */
    phases(): IssueListPhaseDurations {
      return [...durations];
    },
    /**
     * A coalesced request reuses another request's read and never runs its own
     * list phases, so it reports the shared read's phases it did not time itself.
     */
    merged,
    header(shared: IssueListPhaseDurations = []) {
      return [
        `paperclip_issue_list;dur=${(performance.now() - start).toFixed(1)}`,
        ...merged(shared).map(([phase, duration]) => `issue_list_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}

/** Rounds phase durations to whole milliseconds for a log line. */
export function issueListPhasesForLog(phases: IssueListPhaseDurations): Record<string, number> {
  return Object.fromEntries(phases.map(([phase, duration]) => [phase, Math.round(duration)]));
}
