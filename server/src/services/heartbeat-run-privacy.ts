import type { Db } from "@paperclipai/db";
import { issues, heartbeatRuns } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import {
  canActorReadExecutionWorkspace,
  issuePrivacyMode,
  issueReadSqlCondition,
  type AuthorizationActor,
  type AuthorizationDecision,
  type authorizationService,
} from "./authorization.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { restrictedRunIds } from "./run-access-restrictions.js";

type RunIssueBinding = {
  /** The run itself, or null for a binding that stands for a task and no run: only a run can be restricted. */
  id: string | null;
  companyId: string;
  scopeKind?: "company" | "issue" | null;
  issueId?: string | null;
};

type RunReadAccess = {
    decideReads?: ReturnType<typeof authorizationService>["decideReads"];
    decide(input: {
      actor: AuthorizationActor;
      action: "issue:read";
      resource: {
        type: "issue";
        companyId: string;
        issueId: string;
        projectId: null;
        parentIssueId: null;
        assigneeAgentId: null;
        assigneeUserId: null;
      };
    }): Promise<AuthorizationDecision>;
};

/**
 * STUDIO-0186: a restricted run is refused to every reader, whatever the task allows, until the restriction is lifted.
 */
export async function canActorReadHeartbeatRun(
  db: Db,
  access: RunReadAccess,
  actor: AuthorizationActor,
  run: RunIssueBinding,
): Promise<boolean> {
  if (!(await canActorReadRunTask(db, access, actor, run))) return false;
  return !run.id || !(await restrictedRunIds(db, [run.id])).has(run.id);
}

async function canActorReadRunTask(
  db: Db,
  access: RunReadAccess,
  actor: AuthorizationActor,
  run: Omit<RunIssueBinding, "id">,
): Promise<boolean> {
  if (run.scopeKind === "company") return true;
  const issueId = run.issueId;
  if (!issueId) return false;

  // Callers pass the pooled Db, not a transaction. The existence check and
  // the issue:read decision only read, so each rebuilds after a transient
  // disconnect without replaying the other.
  const issueExists = await retryIdempotentDatabaseOperation(() => db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
    .then((rows) => rows.length > 0));
  if (!issueExists) return false;

  const decision = await retryIdempotentDatabaseOperation(() => access.decide({
    actor,
    action: "issue:read",
    resource: {
      type: "issue",
      companyId: run.companyId,
      issueId,
      projectId: null,
      parentIssueId: null,
      assigneeAgentId: null,
      assigneeUserId: null,
    },
  }));
  return decision.allowed;
}

type RunReadOptions = {
    /**
     * Company ID for which the caller already verified `company_scope:read`
     * in this request. When set for an eligible board actor, existence and
     * privacy are evaluated in one SQL query via `issueReadSqlCondition`
     * instead of separate issue-existence, issue-privacy, and project reads.
     */
    verifiedCompanyScopeReadId?: string;
};

export async function getHeartbeatRunReadDecisions(
  db: Db,
  access: RunReadAccess,
  actor: AuthorizationActor,
  runs: readonly RunIssueBinding[],
  options?: RunReadOptions,
): Promise<boolean[]> {
  const taskDecisions = await getRunTaskReadDecisions(db, access, actor, runs, options);
  const restricted = await restrictedRunIds(db, runs.map((run, index) => taskDecisions[index] ? run.id : null));
  if (restricted.size === 0) return taskDecisions;
  return taskDecisions.map((allowed, index) => {
    const runId = runs[index]!.id;
    return allowed && !(runId && restricted.has(runId));
  });
}

/**
 * Among refused runs, those only their restriction closes: the reader may still read the task. Such a row keeps who the
 * run answers to, so the inbox shows it to the same people as before and agrees with its badge.
 */
export async function runsClosedOnlyByRestriction(
  db: Db,
  access: RunReadAccess,
  actor: AuthorizationActor,
  runs: readonly (RunIssueBinding & { id: string })[],
  decisions: readonly boolean[],
): Promise<Set<string>> {
  const restricted = await restrictedRunIds(db, runs.map((run, index) => decisions[index] ? null : run.id));
  if (restricted.size === 0) return restricted;
  const closed = runs.filter((run) => restricted.has(run.id));
  const readable = await getRunTaskReadDecisions(db, access, actor, closed);
  return new Set(closed.filter((_run, index) => readable[index]).map((run) => run.id));
}

async function getRunTaskReadDecisions(
  db: Db,
  access: RunReadAccess,
  actor: AuthorizationActor,
  runs: readonly RunIssueBinding[],
  options?: RunReadOptions,
): Promise<boolean[]> {
  const decideReads = access.decideReads;
  if (decideReads) {
    const bindings = runs.map(run => ({ companyId: run.companyId, scopeKind: run.scopeKind, issueId: run.issueId }));
    const key = (companyId: string, issueId: string) => JSON.stringify([companyId, issueId]);
    const issuesByCompany = new Map<string, Set<string>>();
    for (const run of bindings) {
      if (run.scopeKind === "company" || !run.issueId) continue;
      let ids = issuesByCompany.get(run.companyId);
      if (!ids) { ids = new Set(); issuesByCompany.set(run.companyId, ids); }
      ids.add(run.issueId);
    }
    const verifiedCompanyId = options?.verifiedCompanyScopeReadId;
    const canUseBoardSqlPushdown = Boolean(
      verifiedCompanyId
      && actor.type === "board"
      && actor.source !== "mcp_oauth"
      && !actor.ignoreInstanceAdmin
      && !actor.authorizingUserId
      && issuePrivacyMode() !== "shadow"
      && bindings.every((run) => run.companyId === verifiedCompanyId)
      && issuesByCompany.size === 1
      && issuesByCompany.has(verifiedCompanyId),
    );
    if (canUseBoardSqlPushdown) {
      const readCondition = await retryIdempotentDatabaseOperation(() => issueReadSqlCondition(db, actor));
      const ids = [...issuesByCompany.get(verifiedCompanyId!)!];
      const allowedIds = new Set<string>();
      for (let offset = 0; offset < ids.length; offset += 500) {
        const chunk = ids.slice(offset, offset + 500);
        const readable = await retryIdempotentDatabaseOperation(() => db
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.companyId, verifiedCompanyId!), inArray(issues.id, chunk), readCondition)));
        for (const { id } of readable) allowedIds.add(id);
      }
      return bindings.map(run => run.scopeKind === "company" || Boolean(run.issueId && allowedIds.has(run.issueId)));
    }
    const resources: Parameters<typeof decideReads>[1] = [];
    for (const [companyId, issueIds] of issuesByCompany) {
      const ids = [...issueIds];
      for (let offset = 0; offset < ids.length; offset += 500) {
        const chunk = ids.slice(offset, offset + 500);
        const existing = await retryIdempotentDatabaseOperation(() => db
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), inArray(issues.id, chunk))));
        for (const { id: issueId } of existing) resources.push({
          type: "issue", companyId, issueId, projectId: null, parentIssueId: null,
          assigneeAgentId: null, assigneeUserId: null,
        });
      }
    }
    const allowed = new Map<string, boolean>();
    if (resources.length) {
      const decisions = await retryIdempotentDatabaseOperation(() => decideReads(actor, resources));
      for (let index = 0; index < resources.length; index++) {
        const resource = resources[index];
        if (resource.type === "issue" && resource.issueId) {
          allowed.set(key(resource.companyId, resource.issueId), decisions[index]?.allowed === true);
        }
      }
    }
    return bindings.map(run => run.scopeKind === "company" || Boolean(run.issueId && allowed.get(key(run.companyId, run.issueId))));
  }
  const decisions = new Map<string, Promise<boolean>>();
  return Promise.all(runs.map(run => {
    const binding = { companyId: run.companyId, scopeKind: run.scopeKind, issueId: run.issueId };
    const key = JSON.stringify([binding.companyId, binding.scopeKind === "company", binding.issueId ?? null]);
    let decision = decisions.get(key);
    if (!decision) {
      decision = canActorReadRunTask(db, access, actor, binding);
      decisions.set(key, decision);
    }
    return decision;
  }));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function firstFinite(...values: unknown[]): number | null {
  for (const value of values) {
    const parsed = finiteNumber(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function pickTokenUsage(value: unknown) {
  const usage = asRecord(value);
  if (!usage) return null;
  const picked = {
    inputTokens: firstFinite(usage.inputTokens, usage.input_tokens),
    cachedInputTokens: firstFinite(usage.cachedInputTokens, usage.cached_input_tokens),
    outputTokens: firstFinite(usage.outputTokens, usage.output_tokens),
    totalTokens: firstFinite(usage.totalTokens, usage.total_tokens),
  };
  return Object.values(picked).some((item) => item !== null) ? picked : null;
}

function runDurationMs(row: Record<string, unknown>) {
  const startedAt = row.startedAt instanceof Date ? row.startedAt : new Date(String(row.startedAt ?? ""));
  const finishedAt = row.finishedAt instanceof Date ? row.finishedAt : new Date(String(row.finishedAt ?? ""));
  if (Number.isNaN(startedAt.getTime())) return null;
  const endMs = Number.isNaN(finishedAt.getTime()) ? Date.now() : finishedAt.getTime();
  return Math.max(0, endMs - startedAt.getTime());
}

/**
 * Locked list-row disclosure for an issue-bound run the actor cannot read.
 * Keep only identity, timing, status, and budget-oversight fields.
 */
export function redactHeartbeatRunListRow<T extends Record<string, unknown> & { id: string }>(row: T) {
  const usage = asRecord(row.usageJson);
  const result = asRecord(row.resultJson);
  const costUsd = firstFinite(
    row.costUsd,
    result?.costUsd,
    result?.cost_usd,
    result?.total_cost_usd,
    usage?.costUsd,
    usage?.cost_usd,
    usage?.total_cost_usd,
  );

  return {
    id: row.id,
    companyId: row.companyId,
    agentId: row.agentId,
    agentName: row.agentName,
    adapterType: row.adapterType,
    invocationSource: row.invocationSource,
    status: row.status,
    startedAt: row.startedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    durationMs: runDurationMs(row),
    costUsd,
    usageJson: pickTokenUsage(row.usageJson ?? {
      inputTokens: row.inputTokens,
      cachedInputTokens: row.cachedInputTokens,
      outputTokens: row.outputTokens,
      totalTokens: row.totalTokens,
    }),
    redacted: true,
  };
}

/** Check all durable sources, including tombstones left after a task/run is deleted. */
export async function canActorReadWorkspaceOperation(
  db: Db,
  access: Parameters<typeof canActorReadHeartbeatRun>[1],
  actor: AuthorizationActor,
  operation: { companyId: string; issueId?: string | null; heartbeatRunId?: string | null; executionWorkspaceId?: string | null; metadata?: Record<string, unknown> | null },
): Promise<boolean> {
  const sourceIds = (key: string, current?: string | null) => {
    const history = asRecord(operation.metadata?.[key]);
    return new Set([...Object.keys(history ?? {}), ...(current ? [current] : [])]);
  };
  const issueIds = sourceIds("_issuePrivacySources", operation.issueId);
  const runIds = sourceIds("_runPrivacySources", operation.heartbeatRunId);
  for (const issueId of issueIds) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(issueId)) return false;
    if (!(await canActorReadHeartbeatRun(db, access, actor, { id: null, companyId: operation.companyId, scopeKind: "issue", issueId }))) return false;
  }
  for (const runId of runIds) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(runId)) return false;
    const [run] = await db.select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      scopeKind: heartbeatRuns.scopeKind,
      issueId: heartbeatRuns.issueId,
    }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, operation.companyId))).limit(1);
    if (!run || !(await canActorReadHeartbeatRun(db, access, actor, run))) return false;
  }
  if (operation.executionWorkspaceId) {
    if (!(await canActorReadExecutionWorkspace(db, actor, operation.executionWorkspaceId))) return false;
  }
  return issueIds.size > 0 || runIds.size > 0 || Boolean(operation.executionWorkspaceId);
}
