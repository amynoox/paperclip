import type { Db } from "@paperclipai/db";
import type { IssueRecoveryAction } from "@paperclipai/shared";
import { agentRuntimeState, heartbeatRunAccessRestrictions, heartbeatRuns } from "@paperclipai/db";
import { and, eq, inArray, isNull, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";

const CHUNK = 500;

/** STUDIO-0186: the runs, among those given, whose content is closed at this moment. */
export async function restrictedRunIds(
  db: Pick<Db, "select">,
  runIds: Iterable<string | null | undefined>,
): Promise<Set<string>> {
  const ids = [...new Set([...runIds].filter((id): id is string => Boolean(id)))];
  const restricted = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += CHUNK) {
    const rows = await retryIdempotentDatabaseOperation(() => db
      .select({ runId: heartbeatRunAccessRestrictions.runId })
      .from(heartbeatRunAccessRestrictions)
      .where(and(
        inArray(heartbeatRunAccessRestrictions.runId, ids.slice(offset, offset + CHUNK)),
        isNull(heartbeatRunAccessRestrictions.liftedAt),
      )));
    for (const { runId } of rows) restricted.add(runId);
  }
  return restricted;
}

export async function isRunRestricted(db: Pick<Db, "select">, runId: string): Promise<boolean> {
  return (await restrictedRunIds(db, [runId])).has(runId);
}

/** The same rule for readers that page or count in SQL. */
export function runIsNotRestricted(runId: AnyColumn): SQL {
  return sql`not exists (
    select 1 from ${heartbeatRunAccessRestrictions} as restriction
    where restriction.run_id = ${runId} and restriction.lifted_at is null
  )`;
}

/**
 * The agents, among those given, whose error line repeats a run that is closed now: either their last run is
 * closed, or the text is the one of a closed run (an agent keeps the first 500 characters of it). A later run
 * that failed with the same words owns the line, so it stays shown.
 * The stored line stays as it is, since recovery decisions compare it.
 */
export async function agentsShowingRestrictedError(
  db: Pick<Db, "select">,
  agents: readonly { id: string; errorReason?: string | null }[],
): Promise<Set<string>> {
  const shown = new Map(agents.flatMap((agent) => agent.errorReason ? [[agent.id, agent.errorReason] as const] : []));
  const hidden = new Set<string>();
  const ids = [...shown.keys()];
  const lastRun = alias(heartbeatRuns, "last_run");
  const repeats = (reason: string | undefined, error: string | null) => {
    const text = error?.trim();
    return Boolean(text) && (reason === text || reason === `${text!.slice(0, 499)}…`);
  };
  for (let offset = 0; offset < ids.length; offset += CHUNK) {
    const rows = await retryIdempotentDatabaseOperation(() => db
      .select({
        agentId: heartbeatRuns.agentId,
        runId: heartbeatRuns.id,
        error: heartbeatRuns.error,
        lastRunId: lastRun.id,
        lastRunError: lastRun.error,
      })
      .from(heartbeatRunAccessRestrictions)
      .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, heartbeatRunAccessRestrictions.runId))
      .leftJoin(agentRuntimeState, eq(agentRuntimeState.agentId, heartbeatRuns.agentId))
      .leftJoin(lastRun, eq(lastRun.id, agentRuntimeState.lastRunId))
      .where(and(
        inArray(heartbeatRuns.agentId, ids.slice(offset, offset + CHUNK)),
        isNull(heartbeatRunAccessRestrictions.liftedAt),
      )));
    for (const row of rows) {
      const reason = shown.get(row.agentId);
      // When the last run is closed too, its own row hides the line.
      if (row.lastRunId === row.runId || (repeats(reason, row.error) && !repeats(reason, row.lastRunError))) {
        hidden.add(row.agentId);
      }
    }
  }
  return hidden;
}

/**
 * The activity row of a released environment repeats the error of its run. Its readers get the row without that
 * error while the run is closed; the stored row stays as it is.
 */
export async function withoutRestrictedRunErrors<
  T extends { action: string; runId: string | null; details: Record<string, unknown> | null },
>(db: Pick<Db, "select">, rows: T[]): Promise<T[]> {
  const repeatsError = (row: T) => row.action === "environment.lease_released" && Boolean(row.details?.failureReason);
  const restricted = await restrictedRunIds(db, rows.filter(repeatsError).map((row) => row.runId));
  if (restricted.size === 0) return rows;
  return rows.map((row) => row.runId && restricted.has(row.runId) && repeatsError(row)
    ? { ...row, details: { ...row.details, failureReason: null } }
    : row);
}

/**
 * A recovery action opened after a failed workspace restore repeats the error of its run in its evidence. Only what
 * leaves for a reader goes through here: recovery itself reads the evidence and writes it back whole.
 */
export async function withoutRestrictedRestoreFailures<T extends { evidence: Record<string, unknown> }>(
  db: Pick<Db, "select">,
  actions: T[],
): Promise<T[]> {
  const runOf = ({ evidence }: T) =>
    evidence?.restoreFailure && typeof evidence.runId === "string" ? evidence.runId : null;
  const restricted = await restrictedRunIds(db, actions.map(runOf));
  if (restricted.size === 0) return actions;
  return actions.map((action) => {
    const runId = runOf(action);
    if (!runId || !restricted.has(runId)) return action;
    const { restoreFailure: _restoreFailure, ...evidence } = action.evidence;
    return { ...action, evidence };
  });
}

type RecoveryActionReads = {
  getActiveForIssue(companyId: string, issueId: string, dbOrTx?: Db): Promise<IssueRecoveryAction | null>;
  listActiveForIssues(companyId: string, issueIds: string[]): Promise<Map<string, IssueRecoveryAction>>;
};

/** The recovery service as routes read it, for answers that go to a person or an agent. */
export function recoveryActionsForReaders<Service extends RecoveryActionReads>(db: Pick<Db, "select">, service: Service): Service {
  const reads: RecoveryActionReads = {
    getActiveForIssue: async (companyId, issueId, dbOrTx) => {
      const action = await service.getActiveForIssue(companyId, issueId, dbOrTx);
      return action ? (await withoutRestrictedRestoreFailures(dbOrTx ?? db, [action]))[0]! : action;
    },
    listActiveForIssues: async (companyId, issueIds) => {
      const actions = await service.listActiveForIssues(companyId, issueIds);
      if (!actions?.size) return actions;
      const shown = await withoutRestrictedRestoreFailures(db, [...actions.values()]);
      return new Map([...actions.keys()].map((issueId, index) => [issueId, shown[index]!]));
    },
  };
  return { ...service, ...reads };
}
