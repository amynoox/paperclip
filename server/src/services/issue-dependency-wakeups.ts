import { and, eq, gte, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { activityLog, agentWakeupRequests, issueRelations, issues } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import type { LogActivityInput } from "./activity-log.js";

export const ISSUE_BLOCKERS_RESOLVED_WAKE_REASON = "issue_blockers_resolved";

export const ISSUE_CHILDREN_COMPLETED_WAKE_REASON = "issue_children_completed";

const DEPENDENCY_RESOLVED_WAKE_REASONS = [ISSUE_BLOCKERS_RESOLVED_WAKE_REASON, ISSUE_CHILDREN_COMPLETED_WAKE_REASON];

export const dependencyResolvedWakePayloadSql =
  sql`${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,wakeReason}' in (${sql.join(
    DEPENDENCY_RESOLVED_WAKE_REASONS.map(reason => sql`${reason}`), sql`, `)})`;

export function isDependencyResolvedWakePayload(payload: Record<string, unknown> | null | undefined): boolean {
  const context = payload?._paperclipWakeContext;
  return context !== null && typeof context === "object" && !Array.isArray(context)
    && DEPENDENCY_RESOLVED_WAKE_REASONS.includes(String((context as Record<string, unknown>).wakeReason));
}

/**
 * Whether moving an issue into `blocked` should immediately wake its assignee
 * because every recorded blocker is already resolved ("blockers restored").
 *
 * The assignee agent blocking its own issue is declaring a wait on something
 * outside the blocker graph (a pending confirmation, a human action). Waking it
 * straight back made it re-block in a loop: every re-block stamps a new
 * `blockedTransitionAt`, so the ready-state dedup key never matched and the
 * agent was woken again on each run (five wakes in four minutes observed).
 * Board or other-actor transitions and assignee changes still wake, and the
 * dependency backstop still covers a genuinely stranded issue.
 */
export function shouldWakeOnRestoredBlockedDependency(input: {
  previousStatus: string;
  nextStatus: string;
  previousAssigneeAgentId: string | null;
  nextAssigneeAgentId: string | null;
  blockerSetEdited: boolean;
  actorType: string;
  actorAgentId: string | null;
}): boolean {
  if (input.nextStatus !== "blocked" || !input.nextAssigneeAgentId) return false;
  const assigneeChanged = input.previousAssigneeAgentId !== input.nextAssigneeAgentId;
  if (input.previousStatus === "blocked" && !input.blockerSetEdited && !assigneeChanged) return false;
  const selfBlockedByAssignee =
    input.actorType === "agent" &&
    input.actorAgentId !== null &&
    input.actorAgentId === input.nextAssigneeAgentId &&
    !assigneeChanged;
  return !selfBlockedByAssignee;
}

// A wake counts as "already delivered or in flight for the current ready state"
// for these statuses. The level-triggered state key uses this full set so that
// one wake for a ready state suppresses further wakes for the SAME state. This
// bounds reconciliation: after one wake, later passes find the completed row.
const IDEMPOTENT_DEPENDENCY_WAKE_STATUSES = [
  "queued",
  "deferred_issue_execution",
  "claimed",
  "completed",
] as const;

// A wake counts as "still in flight" for these statuses. The `completed` status
// is not in this set on purpose. Dependency readiness is level-triggered, so a
// historical completed per-edge wake must never suppress a new wake for the
// current ready state. The dedup uses this set only for the legacy per-edge key
// and for old no-cycle state keys that are still queued after a deploy.
const IN_FLIGHT_DEPENDENCY_WAKE_STATUSES = [
  "queued",
  "deferred_issue_execution",
  "claimed",
] as const;

const IDEMPOTENT_DEPENDENCY_WAKE_STATUS_SET = new Set<string>(IDEMPOTENT_DEPENDENCY_WAKE_STATUSES);
const IN_FLIGHT_DEPENDENCY_WAKE_STATUS_SET = new Set<string>(IN_FLIGHT_DEPENDENCY_WAKE_STATUSES);

export type IssueBlockersResolvedWakeCycleInput = Date | string | null | undefined;

export type IssueBlockersResolvedReadyStateInput = {
  dependentIssueId: string;
  blockerIssueIds: string[];
  blockedTransitionAt?: IssueBlockersResolvedWakeCycleInput;
};

/**
 * Canonical blocked-cycle stamp for the dependency-ready state key.
 * `blockedTransitionAt` is UTC ISO-8601, or `none` when the dependent has no
 * recorded transition into `blocked`.
 */
export function formatIssueBlockersResolvedWakeCycle(
  blockedTransitionAt: IssueBlockersResolvedWakeCycleInput,
): string {
  if (blockedTransitionAt == null || blockedTransitionAt === "") return "none";
  const parsed = blockedTransitionAt instanceof Date
    ? blockedTransitionAt
    : new Date(blockedTransitionAt);
  if (Number.isNaN(parsed.getTime())) return "none";
  return parsed.toISOString();
}

function uniqueSortedBlockerIssueIds(blockerIssueIds: string[]): string[] {
  return [...new Set(blockerIssueIds.filter(Boolean))].sort();
}

function hashBlockerReadyStateDigest(sortedBlockerIssueIds: string[], cycle: string | null): string {
  const payload = cycle == null
    ? sortedBlockerIssueIds.join(",")
    : `${sortedBlockerIssueIds.join(",")}\n${cycle}`;
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

function buildStateKey(dependentIssueId: string, digest: string, blockerCount: number): string {
  return [
    ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
    "state",
    dependentIssueId,
    String(blockerCount),
    digest,
  ].join(":");
}

/**
 * Legacy per-edge idempotency key. One key encodes a single resolved blocker
 * edge `issue_blockers_resolved:{dependentIssueId}:{resolvedBlockerIssueId}`.
 * The dedup keeps this format only to read wake rows written before the
 * level-triggered state key existed.
 */
export function buildIssueBlockersResolvedWakeIdempotencyKey(input: {
  dependentIssueId: string;
  resolvedBlockerIssueId: string;
}) {
  return [
    ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
    input.dependentIssueId,
    input.resolvedBlockerIssueId,
  ].join(":");
}

/**
 * Pre-cycle level-triggered key. Rows written before the ready state included
 * `blockedTransitionAt` hashed only the sorted blocker ids. Lookup still reads
 * this format so an in-flight deploy-overlap wake can suppress a duplicate.
 */
export function buildIssueBlockersResolvedWakeStateKeyWithoutCycle(input: {
  dependentIssueId: string;
  blockerIssueIds: string[];
}) {
  const sortedBlockerIssueIds = uniqueSortedBlockerIssueIds(input.blockerIssueIds);
  return buildStateKey(
    input.dependentIssueId,
    hashBlockerReadyStateDigest(sortedBlockerIssueIds, null),
    sortedBlockerIssueIds.length,
  );
}

/**
 * Level-triggered idempotency key. One key encodes the full set of blockers that
 * defines the current dependency-ready state plus the dependent's current
 * blocked cycle (`blockedTransitionAt`, or `none`). Two wakes for the same ready
 * state share the key. A wake from an earlier blocked cycle has a different
 * cycle stamp, so it produces a different key and never suppresses the current
 * wake. All three emit paths (route-time, finalize-time, periodic backstop) use
 * this key so they share one idempotency rule.
 */
export function buildIssueBlockersResolvedWakeStateKey(input: IssueBlockersResolvedReadyStateInput) {
  const sortedBlockerIssueIds = uniqueSortedBlockerIssueIds(input.blockerIssueIds);
  const cycle = formatIssueBlockersResolvedWakeCycle(input.blockedTransitionAt);
  return buildStateKey(
    input.dependentIssueId,
    hashBlockerReadyStateDigest(sortedBlockerIssueIds, cycle),
    sortedBlockerIssueIds.length,
  );
}

function parseWakeCycleDate(blockedTransitionAt: IssueBlockersResolvedWakeCycleInput): Date | null {
  if (blockedTransitionAt == null || blockedTransitionAt === "") return null;
  const parsed = blockedTransitionAt instanceof Date
    ? blockedTransitionAt
    : new Date(blockedTransitionAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

function wakeCoversIssueBlockersResolvedReadyState(
  wake: {
    status: string;
    idempotencyKey: string | null;
    requestedAt: Date;
  },
  keys: {
    cycleKey: string;
    oldStateKey: string;
    legacyKeys: Set<string>;
    blockedTransitionAt: Date | null;
  },
): boolean {
  const idempotencyKey = wake.idempotencyKey;
  if (!idempotencyKey) return false;

  if (idempotencyKey === keys.cycleKey) {
    return IDEMPOTENT_DEPENDENCY_WAKE_STATUS_SET.has(wake.status);
  }

  if (idempotencyKey === keys.oldStateKey) {
    if (IN_FLIGHT_DEPENDENCY_WAKE_STATUS_SET.has(wake.status)) return true;
    if (wake.status !== "completed") return false;
    if (!keys.blockedTransitionAt) return true;
    return wake.requestedAt.getTime() >= keys.blockedTransitionAt.getTime();
  }

  if (keys.legacyKeys.has(idempotencyKey)) {
    return IN_FLIGHT_DEPENDENCY_WAKE_STATUS_SET.has(wake.status);
  }

  return false;
}

/**
 * Find a wake that already covers the current dependency-ready state of the
 * dependent issue. The check is level-triggered and cycle-aware:
 *
 * - The cycle-aware state key matches a wake in any idempotent status
 *   (including `completed`). This suppresses a duplicate for the SAME ready
 *   state, including the current blocked cycle.
 * - The old no-cycle state key matches in-flight statuses (deploy overlap),
 *   or a `completed` wake whose `requestedAt` is at or after the current
 *   `blockedTransitionAt` (same cycle). A completed old-key wake from a
 *   previous cycle does not suppress.
 * - Each legacy per-edge key matches only a wake that is still in flight.
 *
 * Returns the first matching wake or `null`.
 */
export async function findExistingIssueBlockersResolvedWakeForReadyState(
  db: Db,
  input: {
    companyId: string;
    dependentIssueId: string;
    blockerIssueIds: string[];
    blockedTransitionAt?: IssueBlockersResolvedWakeCycleInput;
  },
) {
  const cycleKey = buildIssueBlockersResolvedWakeStateKey(input);
  const oldStateKey = buildIssueBlockersResolvedWakeStateKeyWithoutCycle(input);
  const legacyKeyList = [
    ...new Set(
      input.blockerIssueIds
        .filter(Boolean)
        .map((resolvedBlockerIssueId) =>
          buildIssueBlockersResolvedWakeIdempotencyKey({
            dependentIssueId: input.dependentIssueId,
            resolvedBlockerIssueId,
          }),
        ),
    ),
  ];
  const lookupKeys = [...new Set([cycleKey, oldStateKey, ...legacyKeyList])];
  const blockedTransitionAt = parseWakeCycleDate(input.blockedTransitionAt);

  const rows = await db
    .select({
      id: agentWakeupRequests.id,
      status: agentWakeupRequests.status,
      idempotencyKey: agentWakeupRequests.idempotencyKey,
      requestedAt: agentWakeupRequests.requestedAt,
    })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, input.companyId),
        inArray(agentWakeupRequests.idempotencyKey, lookupKeys),
      ),
    );

  const covering = rows.find((row) =>
    wakeCoversIssueBlockersResolvedReadyState(row, {
      cycleKey,
      oldStateKey,
      legacyKeys: new Set(legacyKeyList),
      blockedTransitionAt,
    }),
  );
  return covering ?? null;
}

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function hasUnfinishedBlockers(dbOrTx: Db | DbTransaction, task: { companyId: string; id: string }): Promise<boolean> {
  try {
    return await dbOrTx.transaction(async (read) => (await read
      .select({ blockerId: issueRelations.issueId })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(and(
        eq(issueRelations.companyId, task.companyId),
        eq(issueRelations.relatedIssueId, task.id),
        eq(issueRelations.type, "blocks"),
        ne(issues.status, "done"),
      ))
      .limit(1)).length > 0);
  } catch (err) {
    logger.warn({ err, issueId: task.id }, "failed to read task blockers");
    return false;
  }
}

export const ISSUE_BLOCKERS_RESOLVED_WAKE_EMITTED_ACTION = "issue.blockers_resolved_wake_emitted";
export const ISSUE_BLOCKERS_RESOLVED_WAKE_DEFERRED_ACTION = "issue.blockers_resolved_wake_deferred";

/**
 * STUDIO-0117: the request row a dependency wake wrote when it started no run,
 * found by its idempotency key (a coalesced execution wait keeps the key it was
 * asked with in `executionWait.requestedIdempotencyKey`). The latest one wins.
 * A wake counted on the row another producer wrote (a kept wake, or a coalesced
 * execution wait) left no trace of its own key: that row, which waits for the
 * same task, says what the wake became.
 */
export async function readIssueBlockersResolvedWakeRequest(
  db: Db,
  input: { companyId: string; agentId: string; dependentIssueId: string; idempotencyKey: string },
) {
  const fields = {
    id: agentWakeupRequests.id,
    status: agentWakeupRequests.status,
    reason: agentWakeupRequests.reason,
    payload: agentWakeupRequests.payload,
    createdAt: agentWakeupRequests.createdAt,
    updatedAt: agentWakeupRequests.updatedAt,
  };
  const rows = await db
    .select(fields)
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, input.companyId),
        eq(agentWakeupRequests.agentId, input.agentId),
        or(
          eq(agentWakeupRequests.idempotencyKey, input.idempotencyKey),
          sql`${agentWakeupRequests.payload}->'executionWait'->>'requestedIdempotencyKey' = ${input.idempotencyKey}`,
        ),
      ),
    );
  const latest = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (latest) return latest;
  const counted = await db
    .select(fields)
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, input.companyId),
        eq(agentWakeupRequests.agentId, input.agentId),
        isNull(agentWakeupRequests.runId),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${input.dependentIssueId}`,
        sql`jsonb_typeof(${agentWakeupRequests.payload}->'executionWait') = 'object'`,
        or(
          and(
            eq(agentWakeupRequests.status, "deferred_issue_execution"),
            eq(agentWakeupRequests.reason, ISSUE_BLOCKERS_RESOLVED_WAKE_REASON),
          ),
          // A coalesced diagnostic is written at each wake counted on it; an older one speaks of an earlier wait.
          and(
            eq(agentWakeupRequests.status, "skipped"),
            like(agentWakeupRequests.idempotencyKey, "execution-wait:%"),
            gte(agentWakeupRequests.updatedAt, new Date(Date.now() - 60_000)),
          ),
        ),
      ),
    );
  return counted.find((row) => row.status === "deferred_issue_execution")
    ?? [...counted].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0]
    ?? null;
}

/**
 * STUDIO-0117: production, 29 Nov 2026 (TR-3243). A dependency wake that
 * started no run was logged `issue.blockers_resolved_wake_emitted` with a null
 * run, which read as delivered while the wake had been held. Log
 * `issue.blockers_resolved_wake_emitted` only for a wake that started a run;
 * otherwise read the request row back and log
 * `issue.blockers_resolved_wake_deferred` with its status, its reason and what
 * it waits for. With `once`, the deferred row is written once per
 * idempotency key (the periodic backstop retries the same ready state).
 */
export async function logIssueBlockersResolvedWakeOutcome(
  db: Db,
  log: (db: Db, input: LogActivityInput) => Promise<unknown>,
  input: {
    companyId: string;
    agentId: string;
    dependentIssueId: string;
    wakeupRunId: string | null;
    idempotencyKey: string | null;
    actorId: string;
    runId?: string | null;
    agentApiKeyId?: string | null;
    source: unknown;
    resolvedBlockerIssueId: string | null;
    blockerIssueIds: unknown[];
    once?: boolean;
  },
) {
  const base = {
    companyId: input.companyId,
    actorType: "system" as const,
    actorId: input.actorId,
    agentId: input.agentId,
    runId: input.runId ?? null,
    ...(input.agentApiKeyId !== undefined ? { agentApiKeyId: input.agentApiKeyId } : {}),
    entityType: "issue",
    entityId: input.dependentIssueId,
  };
  if (input.wakeupRunId) {
    return log(db, {
      ...base,
      action: ISSUE_BLOCKERS_RESOLVED_WAKE_EMITTED_ACTION,
      details: {
        source: input.source,
        wakeupRunId: input.wakeupRunId,
        idempotencyKey: input.idempotencyKey,
        resolvedBlockerIssueId: input.resolvedBlockerIssueId,
        blockerIssueIds: input.blockerIssueIds,
      },
    });
  }
  if (input.once && input.idempotencyKey) {
    const [logged] = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, input.companyId),
          eq(activityLog.action, ISSUE_BLOCKERS_RESOLVED_WAKE_DEFERRED_ACTION),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, input.dependentIssueId),
          sql`${activityLog.details}->>'idempotencyKey' = ${input.idempotencyKey}`,
        ),
      )
      .limit(1);
    if (logged) return null;
  }
  const request = input.idempotencyKey
    ? await readIssueBlockersResolvedWakeRequest(db, {
        companyId: input.companyId,
        agentId: input.agentId,
        dependentIssueId: input.dependentIssueId,
        idempotencyKey: input.idempotencyKey,
      })
    : null;
  const wait = request?.payload?.executionWait;
  const executionWait = wait && typeof wait === "object" && !Array.isArray(wait)
    ? (wait as Record<string, unknown>)
    : null;
  return log(db, {
    ...base,
    action: ISSUE_BLOCKERS_RESOLVED_WAKE_DEFERRED_ACTION,
    details: {
      source: input.source,
      idempotencyKey: input.idempotencyKey,
      resolvedBlockerIssueId: input.resolvedBlockerIssueId,
      blockerIssueIds: input.blockerIssueIds,
      wakeupRequestId: request?.id ?? null,
      status: request?.status ?? null,
      reason: request?.reason ?? null,
      executionWait: executionWait
        ? {
            reason: executionWait.reason ?? null,
            cause: executionWait.cause ?? null,
            recoveryActionId: executionWait.recoveryActionId ?? null,
          }
        : null,
    },
  });
}
