/**
 * STUDIO-0121: wake one role when a blocked issue's blocker needs attention (`blocker_attention`).
 *
 * A blocked issue whose blocking tree does not move (the blocker sits in backlog or todo with nobody on it, the only
 * blocker is done or cancelled while the issue stays blocked, or the issue has no blocker at all) has the computed
 * blocker attention state `needs_attention` (services/issues.ts, readIssueBlockerAttentionBatch). Before this change
 * that state only raised a `blocker_attention` entry in the Board's attention inbox, and no role was woken
 * (production, 29 Nov 2026: about ten tasks of the CTO and the Quality Manager behind a Feedback Manager task left
 * in backlog for 60+ hours).
 *
 * The periodic dependency pass (recovery/service.ts, reconcileResolvedDependencyWakeBackstop, run per blocked issue
 * by the issue recovery worker) now wakes ONE role per blocking state, in this order:
 *   1. `blocker_assignee`: the assignee agent of the blocker that does not move (the terminal blocker), when that
 *      blocker is still open and its agent is invokable and takes wakes: that role can move the chain;
 *   2. `assignee_manager`: the direct manager (`reportsTo`) of the blocked issue's assignee agent;
 *   3. `ceo`: the company's CEO agent (`agents.role = 'ceo'`, the oldest invokable one).
 * The queue starts a run of an agent on an issue it is not assigned to only for a comment, and a comment is the
 * part of a wake the agent reads: the server writes one notice on the woken role's issue (the blocker for rule 1,
 * the blocked issue for rules 2 and 3) and wakes the role on that comment. The wake request carries the dedicated
 * reason `blocker_attention`; its context reads as a comment wake (`issue_commented`), which the issue ownership and
 * dependency gates admit, as for the manager wake of services/recovery/manager-handover.ts.
 *
 * One blocking state wakes once. Its idempotency key is `blocker_attention:<scope>:<id>:<fingerprint>`:
 * - a blocker that is still open is one state for every task it blocks (the Board shows one entry per such blocker):
 *   scope `blocker`, the blocker's id, and its status and assignees in the fingerprint;
 * - with no open blocker, the state is the blocked task's own: scope `issue`, its id, and its blocked transition, its
 *   terminal blocker and status and its unresolved blockers in the fingerprint.
 * A delivered or pending wake with the key ends the state; a refused one is tried again after ten minutes. A new
 * blocking state (another blocker status or assignee, another blocked transition) has another key and wakes again.
 *
 * Not woken, the Board entry staying: a blocked task whose unblock owner is the Board or a person (the owner's
 * decision, `unblockDescriptor`), a task under a pause hold, a task blocked for less than the grace period, and a
 * state for which no candidate is invokable or every wake was refused. The Board's attention list hides a
 * `needs_attention` entry only when a role was woken for its current state (listBlockerAttentionRoleWokenIssueIds).
 */
import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { activityLog, agents, agentWakeupRequests, issueComments, issueRelations, issues, type Db } from "@paperclipai/db";
import type { IssueUnblockDescriptor } from "@paperclipai/shared";
import { logActivity } from "../activity-log.js";
import { evaluateAgentInvokability } from "../agent-invokability.js";
import { authorizationService } from "../authorization.js";
import { parseHeartbeatPolicy } from "../heartbeat/timer-policy.js";
import { issueService } from "../issues.js";
import { isProspectiveBlockedTransition } from "../routable-blocked.js";
import { agentLinkRow, issueLinkRow, keyValueRow, systemNoticePresentation } from "./notice-format.js";

export const BLOCKER_ATTENTION_WAKE_REASON = "blocker_attention";
export const BLOCKER_ATTENTION_ROLE_WOKEN_ACTION = "issue.blocker_attention_role_woken";
export const BLOCKER_ATTENTION_NOTICE_TITLE = "Blocked work stands still: a role is woken";
const ACTOR_ID = "issue-blocker-attention";
/** The comment wake the queue starts for an agent on a task it is not assigned to (manager-handover.ts). */
const COMMENT_WAKE_REASON = "issue_commented";
/** A task blocked for less than this is left alone: its blocker may be getting set up in the same run. */
export const BLOCKER_ATTENTION_WAKE_GRACE_MS = 10 * 60_000;
/** A refused wake (agent paused meanwhile, wake-on-demand off) is tried again, but not more often than this. */
const REFUSED_WAKE_RETRY_MS = 10 * 60_000;
/** Blocked tasks evaluated per company-wide pass; a cursor resumes the rest. */
const MAX_ISSUES_PER_PASS = 50;
const DELIVERED_OR_PENDING_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed", "coalesced", "completed"];
/** Wake requests of one state that did not hold (refused, failed, cancelled) before it is left to the Board. */
const MAX_WAKE_ATTEMPTS_PER_STATE = 3;
/** States whose every candidate refused the wake in this process: not tried again (nor noticed again) before the pause. */
const refusedAt = new Map<string, number>();
const CLOSED_ISSUE_STATUSES = ["done", "cancelled"];
const companyCursors = new Map<string, string>();

export type BlockerAttentionRule = "blocker_assignee" | "assignee_manager" | "ceo";

export type BlockerAttentionWakeup = (agentId: string, input: {
  source: "automation";
  triggerDetail: "system";
  reason: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  requestedByActorType: "system";
  requestedByActorId: string;
  contextSnapshot: Record<string, unknown>;
  allowRunCoalescing: false;
}) => Promise<{ id: string; wakeupRequestId?: string | null } | null | undefined>;

type BlockedIssueRow = {
  id: string; companyId: string; parentId: string | null; identifier: string | null; title: string; status: string;
  assigneeAgentId: string | null; assigneeUserId: string | null; executionRunId: string | null; projectId: string | null;
  responsibleUserId: string | null; blockedTransitionAt: Date | null; unblockDescriptor: IssueUnblockDescriptor | null;
  updatedAt: Date;
};

type BlockerRow = {
  id: string; identifier: string | null; title: string; status: string; parentId: string | null; projectId: string | null;
  assigneeAgentId: string | null; assigneeUserId: string | null; responsibleUserId: string | null; updatedAt: Date;
};

export type BlockerAttentionState = {
  issueId: string;
  scope: "blocker" | "issue";
  key: string;
  fingerprint: string;
  /** The blocker that does not move, when it is another task (open or not). */
  blocker: BlockerRow | null;
  /** True when that blocker is still open: its assignee can move the chain. */
  openBlocker: boolean;
  unresolvedBlockerIssueIds: string[];
  blockedSince: Date | null;
};

const issueFields = {
  id: issues.id, companyId: issues.companyId, parentId: issues.parentId, identifier: issues.identifier, title: issues.title,
  status: issues.status, assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId,
  executionRunId: issues.executionRunId, projectId: issues.projectId, responsibleUserId: issues.responsibleUserId,
  blockedTransitionAt: issues.blockedTransitionAt, unblockDescriptor: issues.unblockDescriptor, updatedAt: issues.updatedAt,
};

function digest(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

/** The Board or a person must decide how the task is unblocked: that stays on the Board, nobody is woken. */
export function blockedIssueNeedsOwnerDecision(issue: {
  id: string; status: string; unblockDescriptor?: IssueUnblockDescriptor | null; blockedTransitionAt?: Date | null;
}) {
  const owner = issue.unblockDescriptor?.owner;
  if (!owner || !isProspectiveBlockedTransition(issue)) return false;
  return owner === "board" || "userId" in owner;
}

/** Whether the computed blocker attention is the state this module acts on. */
type BlockerAttentionLike = { state?: string; blockingTreeLive?: boolean; terminalBlockerIssueId?: string | null };

export function isBlockerAttentionNeedingRole(attention: BlockerAttentionLike | null | undefined) {
  return Boolean(attention && attention.state === "needs_attention" && !attention.blockingTreeLive);
}

/**
 * The blocking state of each blocked task, with its idempotency key. The same function serves the wake pass and the
 * Board's attention list, so both always name the same state.
 */
export async function readBlockerAttentionStates(db: Db, companyId: string, items: Array<{
  issue: { id: string; blockedTransitionAt?: Date | null };
  attention: BlockerAttentionLike;
}>): Promise<Map<string, BlockerAttentionState>> {
  const states = new Map<string, BlockerAttentionState>();
  if (items.length === 0) return states;
  const terminalIds = [...new Set(items.map(item => item.attention.terminalBlockerIssueId)
    .filter((id, index): id is string => Boolean(id) && id !== items[index]!.issue.id))];
  const blockerRows = terminalIds.length ? await db.select({
    id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status, parentId: issues.parentId,
    projectId: issues.projectId, assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId,
    responsibleUserId: issues.responsibleUserId, updatedAt: issues.updatedAt,
  }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, terminalIds))) : [];
  const blockersById = new Map(blockerRows.map(row => [row.id, row]));
  const edges = await db.select({ issueId: issueRelations.relatedIssueId, blockerId: issueRelations.issueId })
    .from(issueRelations)
    .innerJoin(issues, and(eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"),
      inArray(issueRelations.relatedIssueId, items.map(item => item.issue.id)), notInArray(issues.status, ["done"])));
  const unresolvedByIssue = new Map<string, string[]>();
  for (const edge of edges) unresolvedByIssue.set(edge.issueId, [...unresolvedByIssue.get(edge.issueId) ?? [], edge.blockerId]);

  for (const { issue, attention } of items) {
    const terminalId = attention.terminalBlockerIssueId && attention.terminalBlockerIssueId !== issue.id
      ? attention.terminalBlockerIssueId : null;
    const blocker = terminalId ? blockersById.get(terminalId) ?? null : null;
    const openBlocker = Boolean(blocker && !CLOSED_ISSUE_STATUSES.includes(blocker.status));
    const unresolved = [...new Set(unresolvedByIssue.get(issue.id) ?? [])].sort();
    const blockedSince = issue.blockedTransitionAt ?? null;
    if (blocker && openBlocker) {
      const fingerprint = digest([blocker.status, blocker.assigneeAgentId, blocker.assigneeUserId]);
      states.set(issue.id, { issueId: issue.id, scope: "blocker", fingerprint, blocker, openBlocker,
        key: `${BLOCKER_ATTENTION_WAKE_REASON}:blocker:${blocker.id}:${fingerprint}`, unresolvedBlockerIssueIds: unresolved, blockedSince });
    } else {
      const fingerprint = digest([blockedSince?.toISOString() ?? null, terminalId, blocker?.status ?? null, unresolved]);
      states.set(issue.id, { issueId: issue.id, scope: "issue", fingerprint, blocker, openBlocker: false,
        key: `${BLOCKER_ATTENTION_WAKE_REASON}:issue:${issue.id}:${fingerprint}`, unresolvedBlockerIssueIds: unresolved, blockedSince });
    }
  }
  return states;
}

/** Wake requests already holding each key: delivered or pending ends the state, the latest request paces a retry. */
async function readWakesByKey(db: Db, companyId: string, states: BlockerAttentionState[]) {
  const result = new Map<string, { delivered: boolean; attempts: number; lastRequestedAt: Date | null }>();
  if (states.length === 0) return result;
  // (company_id, payload->>'issueId') is indexed; the wake's issue is the blocker (rule 1) or the blocked task.
  const targetIds = [...new Set(states.flatMap(state => [state.issueId, ...(state.blocker ? [state.blocker.id] : [])]))];
  const rows = await db.select({
    key: agentWakeupRequests.idempotencyKey,
    delivered: sql<boolean>`coalesce(bool_or(${inArray(agentWakeupRequests.status, DELIVERED_OR_PENDING_WAKE_STATUSES)}), false)`,
    attempts: sql<number>`count(*)::int`,
    lastRequestedAt: sql<string | null>`max(${agentWakeupRequests.requestedAt})::text`,
  }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId),
    sql`${agentWakeupRequests.payload}->>'issueId' in (${sql.join(targetIds.map(id => sql`${id}`), sql`, `)})`,
    eq(agentWakeupRequests.reason, BLOCKER_ATTENTION_WAKE_REASON),
    inArray(agentWakeupRequests.idempotencyKey, [...new Set(states.map(state => state.key))]),
  )).groupBy(agentWakeupRequests.idempotencyKey);
  for (const row of rows) {
    if (!row.key) continue;
    result.set(row.key, { delivered: Boolean(row.delivered), attempts: Number(row.attempts ?? 0), lastRequestedAt: row.lastRequestedAt ? new Date(row.lastRequestedAt) : null });
  }
  return result;
}

/**
 * The blocked tasks, among `blockedIssues`, whose current `needs_attention` state already woke a role. The Board's
 * attention list leaves their entry out; every other one stays.
 */
export async function listBlockerAttentionRoleWokenIssueIds(db: Db, companyId: string, blockedIssues: Array<{
  id: string; blockedTransitionAt?: Date | null;
  blockerAttention?: BlockerAttentionLike | null;
}>): Promise<Set<string>> {
  const items = blockedIssues.filter(issue => isBlockerAttentionNeedingRole(issue.blockerAttention))
    .map(issue => ({ issue, attention: issue.blockerAttention! }));
  if (items.length === 0) return new Set();
  const states = await readBlockerAttentionStates(db, companyId, items);
  const wakes = await readWakesByKey(db, companyId, [...states.values()]);
  return new Set([...states.values()].filter(state => wakes.get(state.key)?.delivered).map(state => state.issueId));
}

type CompanyAgent = typeof agents.$inferSelect;
type Candidate = { rule: BlockerAttentionRule; agent: CompanyAgent; target: BlockerRow | BlockedIssueRow };
type Skip = { rule: BlockerAttentionRule; agentId: string | null; reason: string };

function invokableAndAwake(agent: CompanyAgent | undefined, companyAgents: CompanyAgent[]): string | null {
  if (!agent) return "missing";
  const invokability = evaluateAgentInvokability(agent, companyAgents);
  if (!invokability.invokable) return invokability.reason;
  if (!parseHeartbeatPolicy(agent).wakeOnDemand) return "wake_on_demand_disabled";
  return null;
}

function chooseCandidates(issue: BlockedIssueRow, state: BlockerAttentionState, companyAgents: CompanyAgent[]) {
  const byId = new Map(companyAgents.map(agent => [agent.id, agent]));
  const candidates: Candidate[] = [];
  const skipped: Skip[] = [];
  const consider = (rule: BlockerAttentionRule, agentId: string | null, target: BlockerRow | BlockedIssueRow) => {
    if (!agentId) { skipped.push({ rule, agentId: null, reason: "none" }); return; }
    const refusal = invokableAndAwake(byId.get(agentId), companyAgents);
    if (refusal) skipped.push({ rule, agentId, reason: refusal });
    else if (!candidates.some(candidate => candidate.agent.id === agentId)) candidates.push({ rule, agent: byId.get(agentId)!, target });
  };
  // 1. The blocker that does not move, when it is still open: its assignee can move the chain.
  if (state.blocker && state.openBlocker) consider("blocker_assignee", state.blocker.assigneeAgentId, state.blocker);
  else skipped.push({ rule: "blocker_assignee", agentId: null, reason: state.blocker ? "blocker_closed" : "no_blocker" });
  // 2. The direct manager of the blocked task's assignee.
  const assignee = issue.assigneeAgentId ? byId.get(issue.assigneeAgentId) : undefined;
  const managerId = assignee?.reportsTo && assignee.reportsTo !== assignee.id ? assignee.reportsTo : null;
  consider("assignee_manager", managerId, issue);
  // 3. The company's CEO (the role holding tasks:unblock), the oldest one if there are several.
  const ceos = companyAgents.filter(agent => agent.role.trim().toLowerCase() === "ceo")
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const ceo = ceos.find(agent => !invokableAndAwake(agent, companyAgents)) ?? ceos[0];
  consider("ceo", ceo?.id ?? null, issue);
  return { candidates, skipped };
}

function label(issue: { identifier: string | null; title: string } | null, readable: boolean) {
  if (!issue) return "none";
  if (!readable) return "a task you cannot read";
  return `${issue.identifier ?? "task"} "${issue.title}"`;
}

function day(at: Date | null) {
  return at ? at.toISOString().replace(/\.\d{3}Z$/, "Z") : "an unknown time";
}

export async function wakeRolesForBlockerAttention(db: Db, deps: {
  enqueueWakeup: BlockerAttentionWakeup;
  /** A pause hold on the task suppresses automatic recovery (pause-hold-guard.ts). */
  isSuppressed?: (companyId: string, issueId: string) => Promise<boolean>;
}, opts: {
  companyId?: string | null;
  issueId?: string | null;
  maxIssues?: number;
  now?: Date;
  graceMs?: number;
  /** Per-caller pacing: a task evaluated less than `recheckMs` ago is skipped. */
  pacing?: { lastEvaluatedAt: Map<string, number>; recheckMs: number };
} = {}) {
  const result = { checked: 0, fresh: 0, needsAttention: 0, woken: 0, alreadyWoken: 0, ownerDecision: 0, deferred: 0, failed: 0,
    retryAt: null as number | null };
  const retryAt = (at: number) => { result.retryAt = result.retryAt === null ? at : Math.min(result.retryAt, at); };
  const now = opts.now ?? new Date();
  const graceMs = opts.graceMs ?? BLOCKER_ATTENTION_WAKE_GRACE_MS;
  const maxIssues = opts.maxIssues ?? MAX_ISSUES_PER_PASS;
  const cursorKey = opts.companyId ?? "*";
  const cursor = opts.issueId ? null : companyCursors.get(cursorKey) ?? null;
  let rows: BlockedIssueRow[] = await db.select(issueFields).from(issues).where(and(
    eq(issues.status, "blocked"), isNull(issues.hiddenAt),
    opts.companyId ? eq(issues.companyId, opts.companyId) : undefined,
    opts.issueId ? eq(issues.id, opts.issueId) : undefined,
    cursor ? gt(issues.id, cursor) : undefined,
  )).orderBy(asc(issues.id)).limit(maxIssues) as BlockedIssueRow[];
  if (!opts.issueId) {
    if (rows.length >= maxIssues) companyCursors.set(cursorKey, rows.at(-1)!.id);
    else companyCursors.delete(cursorKey);
  }
  if (opts.pacing) {
    const { lastEvaluatedAt, recheckMs } = opts.pacing;
    rows = rows.filter(row => {
      const last = lastEvaluatedAt.get(row.id);
      // No deadline is reported for a paced or fresh task: the recovery worker visits every blocked task again on
      // its own reconstruction pass, and a deadline would keep its queue busy for tasks that need nothing.
      if (last !== undefined && now.getTime() - last < recheckMs) return false;
      return true;
    });
  }
  const byCompany = new Map<string, BlockedIssueRow[]>();
  for (const row of rows) {
    // Too fresh: the blocker may be set up by the same run. Checked again after the grace period. A task with
    // no recorded blocked transition (older rows) counts from its last change.
    const since = (row.blockedTransitionAt ?? row.updatedAt).getTime();
    if (now.getTime() - since < graceMs) {
      result.fresh += 1;
      continue;
    }
    byCompany.set(row.companyId, [...byCompany.get(row.companyId) ?? [], row]);
  }
  const issuesSvc = issueService(db);
  const access = authorizationService(db);
  const canRead = async (agent: CompanyAgent, onBehalfOfUserId: string | null,
    issue: { id: string; companyId: string; projectId: string | null; parentId: string | null; assigneeAgentId: string | null;
      assigneeUserId: string | null; status: string }) => (await access.decide({
    actor: { type: "agent", agentId: agent.id, companyId: issue.companyId, onBehalfOfUserId },
    action: "issue:read",
    resource: { type: "issue", companyId: issue.companyId, issueId: issue.id, projectId: issue.projectId,
      parentIssueId: issue.parentId, assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId, status: issue.status },
  })).allowed;

  for (const [companyId, companyRows] of byCompany) {
    result.checked += companyRows.length;
    for (const row of companyRows) opts.pacing?.lastEvaluatedAt.set(row.id, now.getTime());
    const attention = await issuesSvc.listBlockerAttention(companyId, companyRows);
    const needing = companyRows.filter(row => isBlockerAttentionNeedingRole(attention.get(row.id)));
    result.needsAttention += needing.length;
    if (needing.length === 0) continue;
    const states = await readBlockerAttentionStates(db, companyId,
      needing.map(issue => ({ issue, attention: attention.get(issue.id)! })));
    const wakes = await readWakesByKey(db, companyId, [...states.values()]);
    const companyAgents = await db.select().from(agents).where(eq(agents.companyId, companyId));
    const agentsById = new Map(companyAgents.map(agent => [agent.id, agent]));

    for (const issue of needing) {
      const state = states.get(issue.id)!;
      if (blockedIssueNeedsOwnerDecision(issue)) { result.ownerDecision += 1; continue; }
      const prior = wakes.get(state.key);
      if (prior?.delivered) { result.alreadyWoken += 1; continue; }
      // Wakes of this state that never held: given up after a few, the Board entry stays.
      if ((prior?.attempts ?? 0) >= MAX_WAKE_ATTEMPTS_PER_STATE) { result.deferred += 1; continue; }
      const lastAttemptAt = Math.max(prior?.lastRequestedAt?.getTime() ?? 0, refusedAt.get(state.key) ?? 0);
      if (lastAttemptAt > 0 && lastAttemptAt + REFUSED_WAKE_RETRY_MS > now.getTime()) {
        result.deferred += 1;
        retryAt(lastAttemptAt + REFUSED_WAKE_RETRY_MS);
        continue;
      }
      if (deps.isSuppressed && await deps.isSuppressed(companyId, issue.id)) { result.deferred += 1; continue; }

      const { candidates, skipped } = chooseCandidates(issue, state, companyAgents);
      let woken: { candidate: Candidate; run: { id: string; wakeupRequestId?: string | null }; commentId: string } | null = null;
      let failed = false;
      const blockedTaskIds = state.scope === "blocker"
        ? await db.select({ id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status,
          parentId: issues.parentId, projectId: issues.projectId, assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId, companyId: issues.companyId }).from(issueRelations)
          .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
          .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"),
            eq(issueRelations.issueId, state.blocker!.id), notInArray(issues.status, CLOSED_ISSUE_STATUSES), isNull(issues.hiddenAt)))
          .orderBy(asc(issues.identifier)).limit(6)
        : [];
      for (const candidate of candidates) {
        const target = candidate.target;
        const onBehalfOf = target.responsibleUserId ?? null;
        // A role woken on a task it cannot read would get a run it cannot use.
        if (!(await canRead(candidate.agent, onBehalfOf, { ...target, companyId }))) {
          skipped.push({ rule: candidate.rule, agentId: candidate.agent.id, reason: "cannot_read_task" });
          continue;
        }
        const blockerReadable = state.blocker ? candidate.target.id === state.blocker.id
          || await canRead(candidate.agent, onBehalfOf, { ...state.blocker, companyId }) : false;
        const issueReadable = candidate.target.id === issue.id || await canRead(candidate.agent, onBehalfOf, issue);
        const assignee = issue.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) : undefined;
        const blockerAssignee = state.blocker?.assigneeAgentId ? agentsById.get(state.blocker.assigneeAgentId) : undefined;
        let body: string;
        if (candidate.rule === "blocker_assignee") {
          const others: string[] = [];
          for (const blocked of blockedTaskIds.slice(0, 5)) {
            others.push(label(blocked, blocked.id === issue.id ? issueReadable : await canRead(candidate.agent, onBehalfOf, blocked)));
          }
          const more = blockedTaskIds.length > 5 ? " and more" : "";
          body = `This task blocks other work and nothing moves it: it is \`${state.blocker!.status}\` and nobody works on it. `
            + `Blocked behind it: ${others.length ? others.join(", ") : label(issue, issueReadable)}${more} `
            + `(blocked since ${day(state.blockedSince)}). ${candidate.agent.name}, you are its assignee and are woken once for this: `
            + "start it, hand it to the role that should do it, or close it if it is no longer needed and say so on the blocked tasks.";
        } else {
          const as = candidate.rule === "assignee_manager"
            ? `the direct manager of ${assignee?.name ?? "its assignee"}` : "the CEO";
          const why = state.blocker && state.openBlocker
            ? `by ${label(state.blocker, blockerReadable)}, which nothing moves: it is \`${state.blocker.status}\`, `
              + (state.blocker.assigneeAgentId
                ? `its assignee ${blockerAssignee?.name ?? "agent"} cannot be woken (${blockerAssignee?.status ?? "missing"})`
                : state.blocker.assigneeUserId ? "it is assigned to a person" : "nobody is assigned to it")
            : state.blocker
              ? `while its blocker ${label(state.blocker, blockerReadable)} is \`${state.blocker.status}\`: nothing will unblock it`
              : "with no live blocker: nothing will unblock it";
          const todo = state.blocker && state.openBlocker
            ? "get the blocker moving (assign it to a role that can do it, or start it), or re-plan or unblock this task"
            : "unblock it (give it back to its assignee), give it the blocker it really waits on, or close it";
          body = `This task is blocked since ${day(state.blockedSince)} ${why}. ${candidate.agent.name}, you are woken once as ${as}: ${todo}.`;
        }
        // STUDIO-0124: a wake of this state refused earlier (a pause, a hold) already wrote its notice to this role on
        // this task: that notice is reused, never written again while the wake waits (production, TR-4654, 1 Dec 2026:
        // « CEO, you are woken once » written three times, at 20:40, 20:50 and 21:01).
        const [earlier] = await db.select({ id: issueComments.id }).from(agentWakeupRequests)
          .innerJoin(issueComments, and(eq(issueComments.companyId, agentWakeupRequests.companyId),
            sql`${issueComments.id}::text = ${agentWakeupRequests.payload}->>'commentId'`))
          .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, candidate.agent.id),
            eq(agentWakeupRequests.reason, BLOCKER_ATTENTION_WAKE_REASON), eq(agentWakeupRequests.idempotencyKey, state.key),
            sql`${agentWakeupRequests.payload}->>'issueId' = ${target.id}`, eq(issueComments.issueId, target.id)))
          .orderBy(desc(agentWakeupRequests.requestedAt)).limit(1);
        let commentId: string;
        if (earlier) commentId = earlier.id;
        else try {
          const comment = await issuesSvc.addComment(target.id, body, {}, {
            authorType: "system",
            presentation: systemNoticePresentation({ tone: "warning", title: BLOCKER_ATTENTION_NOTICE_TITLE }),
            metadata: {
              version: 1,
              sections: [{
                title: "Role woken",
                rows: [
                  agentLinkRow("Woken role", { id: candidate.agent.id, name: candidate.agent.name }),
                  keyValueRow("Rule", candidate.rule),
                  issueReadable ? issueLinkRow("Blocked task", issue) : keyValueRow("Blocked task", "a task you cannot read"),
                  ...(state.blocker ? [blockerReadable ? issueLinkRow("Blocker", state.blocker) : keyValueRow("Blocker", "a task you cannot read")] : []),
                  keyValueRow("State", "needs_attention"),
                  keyValueRow("Blocked since", day(state.blockedSince)),
                ],
              }],
            },
          });
          commentId = comment.id;
        } catch {
          failed = true;
          break;
        }
        const blockerAttentionWake = {
          key: state.key, scope: state.scope, rule: candidate.rule, state: "needs_attention", reason: "attention_required",
          blockedIssueId: issue.id, blockedIssueIdentifier: issueReadable ? issue.identifier : null,
          blockerIssueId: state.blocker?.id ?? null, blockerIssueIdentifier: state.blocker && blockerReadable ? state.blocker.identifier : null,
          blockerStatus: state.blocker?.status ?? null, blockedSince: state.blockedSince?.toISOString() ?? null,
        };
        try {
          const run = await deps.enqueueWakeup(candidate.agent.id, {
            source: "automation", triggerDetail: "system", reason: BLOCKER_ATTENTION_WAKE_REASON,
            payload: { issueId: target.id, commentId, mutation: BLOCKER_ATTENTION_WAKE_REASON, ...blockerAttentionWake },
            idempotencyKey: state.key,
            requestedByActorType: "system", requestedByActorId: ACTOR_ID,
            contextSnapshot: {
              issueId: target.id, taskId: target.id, wakeReason: COMMENT_WAKE_REASON, commentId, wakeCommentId: commentId,
              source: "issue.comment", blockerAttentionWake,
            },
            // One state per run: merged into another wake, the notice would be the only trace of it.
            allowRunCoalescing: false,
          });
          if (!run) { skipped.push({ rule: candidate.rule, agentId: candidate.agent.id, reason: "wake_refused" }); continue; }
          woken = { candidate, run, commentId };
          break;
        } catch {
          // No wake row holds the key: a later pass tries again.
          failed = true;
          break;
        }
      }

      if (woken) {
        refusedAt.delete(state.key);
        // Another task behind the same stuck blocker, later in this pass, shares the state.
        wakes.set(state.key, { delivered: true, attempts: (prior?.attempts ?? 0) + 1, lastRequestedAt: now });
        result.woken += 1;
        await logActivity(db, {
          companyId, actorType: "system", actorId: ACTOR_ID, action: BLOCKER_ATTENTION_ROLE_WOKEN_ACTION,
          entityType: "issue", entityId: issue.id, agentId: woken.candidate.agent.id, issueId: issue.id,
          details: {
            outcome: "woken", rule: woken.candidate.rule, wokenAgentId: woken.candidate.agent.id,
            wakeupRequestId: woken.run.wakeupRequestId ?? null, runId: woken.run.id, targetIssueId: woken.candidate.target.id,
            commentId: woken.commentId, idempotencyKey: state.key, scope: state.scope, blockerIssueId: state.blocker?.id ?? null,
            blockerStatus: state.blocker?.status ?? null, blockedSince: state.blockedSince?.toISOString() ?? null, skipped,
          },
        });
        continue;
      }
      if (failed) { result.failed += 1; continue; }
      result.deferred += 1;
      // A refused wake is tried again once its pause ends; with no candidate, the worker's next visit reads again.
      if (candidates.length > 0) {
        refusedAt.set(state.key, now.getTime());
        retryAt(now.getTime() + REFUSED_WAKE_RETRY_MS);
      }
      // One row per state saying why nobody was woken; the Board entry stays meanwhile.
      const [logged] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id),
        eq(activityLog.action, BLOCKER_ATTENTION_ROLE_WOKEN_ACTION),
        sql`${activityLog.details}->>'idempotencyKey' = ${state.key}`,
      )).orderBy(desc(activityLog.createdAt)).limit(1);
      if (!logged) {
        await logActivity(db, {
          companyId, actorType: "system", actorId: ACTOR_ID, action: BLOCKER_ATTENTION_ROLE_WOKEN_ACTION,
          entityType: "issue", entityId: issue.id, issueId: issue.id,
          details: {
            outcome: "deferred", deferredReason: candidates.length === 0 ? "no_invokable_role" : "wake_refused",
            idempotencyKey: state.key, scope: state.scope, blockerIssueId: state.blocker?.id ?? null,
            blockerStatus: state.blocker?.status ?? null, blockedSince: state.blockedSince?.toISOString() ?? null, skipped,
          },
        });
      }
    }
  }
  return result;
}
