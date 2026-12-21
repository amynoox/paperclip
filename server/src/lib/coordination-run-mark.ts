// The mark of a coordination run on an issue with unresolved blockers, read by the run-dispatch module (its wake-context
// re-exports it) and by the service that verifies the request (services/coordination-run.ts).

function parseObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * STUDIO-0191: the mark of a coordination run asked for on an issue with unresolved blockers, `coordinationRun:
 * { requestId, … }`, read when the wake is for it, or is a retry the server made of it (it keeps the context, not the
 * wake reason). The mark alone admits nothing: the caller verifies the request (services/coordination-run.ts).
 */
export const COORDINATION_RUN_KEY = "coordinationRun";
export const COORDINATION_RUN_WAKE_REASON = "issue_coordination_requested";

export function readCoordinationRun(contextSnapshot: unknown): { requestId: string } | null {
  const context = parseObject(contextSnapshot);
  const requestId = readNonEmptyString(parseObject(context[COORDINATION_RUN_KEY]).requestId);
  if (!requestId) return null;
  if (readNonEmptyString(context.retryOfRunId) === null &&
    readNonEmptyString(context.wakeReason) !== COORDINATION_RUN_WAKE_REASON) return null;
  return { requestId };
}

/** Whether a wake context carries the mark, whatever its wake reason is by now. */
export function carriesCoordinationRun(contextSnapshot: unknown): boolean {
  return readNonEmptyString(parseObject(parseObject(contextSnapshot)[COORDINATION_RUN_KEY]).requestId) !== null;
}
