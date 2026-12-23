import { useEffect, useRef } from "react";
import type { HeartbeatRun } from "@paperclipai/shared";
import { ApiError } from "../api/api-error";

/**
 * STUDIO-0186: a restriction placed on a finished run, or lifted, reaches the screens that already show the run. They
 * hold its transcript outside the query cache, so they are told directly: each forgets the run and reads it again.
 */
const listeners = new Set<(runId: string) => void>();

export function publishRunAccessChange(runId: string): void {
  for (const listener of [...listeners]) listener(runId);
}

export function useRunAccessChanges(onChange: (runId: string) => void): void {
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    const listener = (runId: string) => latest.current(runId);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
}

/** The run a page shows. Once its own read answers 404, what an earlier read or a list said of its content goes away. */
export function runToShow(run: HeartbeatRun, readError: unknown): HeartbeatRun {
  if (!(readError instanceof ApiError && readError.status === 404)) return run;
  return {
    ...run,
    error: null,
    errorCode: null,
    resultJson: null,
    stdoutExcerpt: null,
    stderrExcerpt: null,
    contextSnapshot: null,
    sessionIdBefore: null,
    sessionIdAfter: null,
    livenessReason: null,
    nextAction: null,
  };
}
