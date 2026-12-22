// The mark of a plugin's wake on an issue with unresolved blockers, read by the run-dispatch module (its wake-context
// re-exports it) and by the service that verifies the wake (services/plugin-blocked-wake.ts).
import { carriesCoordinationRun } from "./coordination-run-mark.js";

function parseObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * STUDIO-0086: the mark of a plugin's wake let through on an issue with unresolved blockers,
 * `pluginBlockedWake: { pluginId, reason }`, read when its reason is one of the closed list and is the reason of the
 * wake. A retry the server creates keeps the context but not the wake reason (`serverRetry`). The mark alone admits
 * nothing: the caller verifies the requester and the plugin against server state (services/plugin-blocked-wake.ts).
 */
export const PLUGIN_BLOCKED_WAKE_KEY = "pluginBlockedWake";

export function readPluginBlockedWake(
  contextSnapshot: unknown,
  allowedReasons: readonly string[],
): { pluginId: string; reason: string; serverRetry: boolean } | null {
  const context = parseObject(contextSnapshot);
  const mark = parseObject(context[PLUGIN_BLOCKED_WAKE_KEY]);
  const pluginId = readNonEmptyString(mark.pluginId);
  const reason = readNonEmptyString(mark.reason);
  if (!pluginId || !reason || !allowedReasons.includes(reason)) return null;
  const serverRetry = readNonEmptyString(context.retryOfRunId) !== null;
  if (!serverRetry && readNonEmptyString(context.wakeReason) !== reason) return null;
  return { pluginId, reason, serverRetry };
}

/**
 * STUDIO-0093: whether a wake context carries a plugin's blocked-issue mark, whatever its wake reason is by now. Such a
 * wake never merges with another wake: merged, it loses its reason or its requester, and with them its way past the
 * blockers (`readPluginBlockedWake`, services/plugin-blocked-wake.ts).
 * STUDIO-0191: a requested coordination run is kept apart for the same reason.
 */
export function carriesPluginBlockedWake(contextSnapshot: unknown): boolean {
  return readNonEmptyString(parseObject(parseObject(contextSnapshot)[PLUGIN_BLOCKED_WAKE_KEY]).pluginId) !== null ||
    carriesCoordinationRun(contextSnapshot);
}
