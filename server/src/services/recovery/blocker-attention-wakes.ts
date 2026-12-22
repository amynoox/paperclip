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
 * The company's blocked-task review (recovery/blocked-task-review.ts, its own recovery queue) now wakes ONE role per
 * blocking state, in this order:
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
 *
 * STUDIO-0127: one wake per role per pass, and only the roots of chains. Production, 30 Nov 2026: the first pass
 * alone would have woken up to 20 roles at once, one wake and one notice per blocked task (the CEO once per task it
 * was the fallback for), and every task of a chain (A blocks B blocks C) was handled, not only the one nothing moves.
 * - The pass is company-wide: every blocked task of the company is evaluated together, so that the tasks of one role
 *   meet in one pass. The pacing (`pacing.recheckMs`) keeps it to one evaluation per company and interval, however many
 *   notices come; a task seen too early, or blocked for less than the grace period, gives back its own deadline.
 * - Chains: a blocked task blocked by another blocked task that itself needs attention is behind it; only the root
 *   of the chain (the one whose blocker nothing moves) wakes a role, the tasks behind it are named in that root's
 *   notice ("also waiting behind it") and wake nobody on their own (blockerAttentionChainRoots). The Board hides a
 *   task behind a root once its root's state woke a role.
 * - One wake per role: the roots whose state needs a wake are grouped by the role chosen for them (same rules, same
 *   order). The role gets ONE notice listing every piece of blocked work and what each needs, and ONE wake. The wake
 *   lands on the role's own task when rule 1 applies to one of them (its first stuck blocker); otherwise on the first
 *   blocked task of its list. The wake payload names every state it covers (`stateKeys`); its idempotency key is the
 *   state's key when it covers one state, `blocker_attention:role:<agent>:<digest of the keys>` otherwise. Each state
 *   keeps its once-ness, attempt cap and retry delay; a role refusing its wake hands its tasks to their next rule, but
 *   a role is never woken twice in one pass.
 *
 * STUDIO-0131: bench of studio.39, 2 Dec 2026.
 * - A blocker held by a person, or by nobody in todo/backlog, woke the CEO through recovery/owner-attention.ts (rule B)
 *   and again through this piece ten minutes later. That piece already stands down when this one woke a role for the
 *   same blocker; this one now stands down for a blocking state whose blocker that piece woke the CEO for in that same
 *   state (its once-ness records: activity `issue.owner_attention_ceo_woken`, outcome `woken`, key
 *   `owner_attention:blocker:<task>:<state>`). Whichever piece reaches the state first wakes; the other leaves it. The
 *   Board entry of such a state is hidden as for a state this piece woke a role for.
 * - A wake deferred behind the live run of the task's assignee is admitted (the queue keeps it as
 *   `deferred_issue_execution`, its row reason `issue_execution_deferred`, then `issue_execution_promoted`) even though
 *   the queue returns no run: it counts as woken, and the wake rows of this piece are read by their payload's
 *   `mutation` as well as by their reason. Before, such a wake read as refused and was sent again after ten minutes.
 */
import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { activityLog, agents, agentWakeupRequests, issueComments, issueRelations, issues, type Db } from "@paperclipai/db";
import type { IssueUnblockDescriptor } from "@paperclipai/shared";
import { logActivity } from "../activity-log.js";
import { evaluateAgentInvokability } from "../agent-invokability.js";
import { authorizationService } from "../authorization.js";
import { parseHeartbeatPolicy } from "../heartbeat/timer-policy.js";
import { issueService } from "../issues.js";
import { isProspectiveBlockedTransition } from "../routable-blocked.js";
import { OWNER_ATTENTION_ACTION, ownerAttentionBlockerKey } from "./owner-attention.js";
import { agentLinkRow, issueLinkRow, keyValueRow, systemNoticePresentation, type NoticeMetadataSection } from "./notice-format.js";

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
/** Blocked tasks read per pass to find the companies due for an evaluation; a cursor resumes the rest. */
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

/**
 * STUDIO-0127: the root of each blocked task's chain. A task blocked by another task of `states` (a blocked task that
 * itself needs attention) is behind it; the root is the first task of the chain that is not behind another one. In a
 * cycle, the smallest id of the cycle is its root. A task with no such blocker is its own root.
 */
export function blockerAttentionChainRoots(states: Map<string, BlockerAttentionState>): Map<string, string> {
  const roots = new Map<string, string>();
  const nextOf = (id: string) => states.get(id)!.unresolvedBlockerIssueIds.find(blockerId => blockerId !== id && states.has(blockerId)) ?? null;
  for (const id of states.keys()) {
    const path: string[] = [];
    let current: string | null = id;
    let root = id;
    while (current) {
      const known = roots.get(current);
      if (known) { root = known; break; }
      const at = path.indexOf(current);
      if (at >= 0) { root = path.slice(at).sort()[0]!; break; }
      path.push(current);
      const next = nextOf(current);
      if (!next) { root = current; break; }
      current = next;
    }
    for (const member of path) roots.set(member, root);
  }
  return roots;
}

type WakeRecord = { delivered: boolean; attempts: number; lastRequestedAt: Date | null };

/**
 * STUDIO-0131: a wake row of this piece. A wake deferred behind a live run keeps `issue_execution_deferred` as its
 * reason, then `issue_execution_promoted`; its payload keeps the piece's `mutation`.
 */
const blockerAttentionWakeRow = () => or(eq(agentWakeupRequests.reason, BLOCKER_ATTENTION_WAKE_REASON),
  sql`${agentWakeupRequests.payload}->>'mutation' = ${BLOCKER_ATTENTION_WAKE_REASON}`);

/**
 * STUDIO-0131: the blocking states, among `states`, whose open blocker recovery/owner-attention.ts already woke the CEO
 * for in that same state (the blocker's status and assignees). That piece keys a blocker held by a person, or by
 * nobody in todo/backlog; no other blocker has such a record.
 */
async function readOwnerAttentionWokenStateKeys(db: Db, companyId: string, states: BlockerAttentionState[]) {
  const byOwnerKey = new Map<string, string[]>();
  for (const state of states) {
    if (state.scope !== "blocker" || !state.openBlocker || !state.blocker) continue;
    const ownerKey = ownerAttentionBlockerKey(state.blocker);
    byOwnerKey.set(ownerKey, [...byOwnerKey.get(ownerKey) ?? [], state.key]);
  }
  if (byOwnerKey.size === 0) return new Set<string>();
  const rows = await db.select({ key: sql<string | null>`${activityLog.details}->>'key'` }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId), eq(activityLog.action, OWNER_ATTENTION_ACTION),
    sql`${activityLog.details}->>'outcome' = 'woken'`,
    sql`${activityLog.details}->>'key' in (${sql.join([...byOwnerKey.keys()].map(key => sql`${key}`), sql`, `)})`,
  ));
  return new Set(rows.flatMap(row => (row.key ? byOwnerKey.get(row.key) : undefined) ?? []));
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Wake requests already holding each key: delivered or pending ends the state, the latest request paces a retry. */
async function readWakesByKey(db: Db, companyId: string, states: BlockerAttentionState[]) {
  const result = new Map<string, WakeRecord>();
  if (states.length === 0) return result;
  const keys = [...new Set(states.map(state => state.key))];
  const keyArray = sql`array[${sql.join(keys.map(key => sql`${key}`), sql`, `)}]::text[]`;
  const fields = {
    id: agentWakeupRequests.id, key: agentWakeupRequests.idempotencyKey, status: agentWakeupRequests.status,
    requestedAt: agentWakeupRequests.requestedAt, stateKeys: sql<unknown>`${agentWakeupRequests.payload}->'stateKeys'`,
  };
  // STUDIO-0127: a wake names its states by its key (one state) or by `stateKeys` (one role's wake for several).
  const coversKeys = or(inArray(agentWakeupRequests.idempotencyKey, keys),
    sql`coalesce(${agentWakeupRequests.payload}->'stateKeys', '[]'::jsonb) ?| ${keyArray}`);
  // (company_id, payload->>'issueId') is indexed; the wake's issue is the blocker (rule 1) or a blocked task.
  const targetIds = [...new Set(states.flatMap(state => [state.issueId, ...(state.blocker ? [state.blocker.id] : [])]))];
  const rows = await db.select(fields).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId),
    sql`${agentWakeupRequests.payload}->>'issueId' in (${sql.join(targetIds.map(id => sql`${id}`), sql`, `)})`,
    blockerAttentionWakeRow(), coversKeys,
  ));
  // STUDIO-0127: a role's wake lands on one task of its list; a state named by it whose landing task is no longer
  // among the blocked work is found through the activity row its blocked task keeps (woken, with the wake's id).
  const seen = new Set(rows.map(row => row.id));
  const logged = await db.select({ wakeId: sql<string | null>`${activityLog.details}->>'wakeupRequestId'` }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"),
    inArray(activityLog.entityId, [...new Set(states.map(state => state.issueId))]),
    eq(activityLog.action, BLOCKER_ATTENTION_ROLE_WOKEN_ACTION), sql`${activityLog.details}->>'outcome' = 'woken'`,
    sql`${activityLog.details}->>'idempotencyKey' = any(${keyArray})`,
  ));
  const missing = [...new Set(logged.map(row => row.wakeId).filter((id): id is string => Boolean(id && UUID.test(id)) && !seen.has(id!)))];
  if (missing.length) {
    rows.push(...await db.select(fields).from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
      inArray(agentWakeupRequests.id, missing), blockerAttentionWakeRow(), coversKeys)));
  }
  const wanted = new Set(keys);
  for (const row of rows) {
    const covered = new Set([row.key, ...(Array.isArray(row.stateKeys) ? row.stateKeys : [])]
      .filter((key): key is string => typeof key === "string" && wanted.has(key)));
    for (const key of covered) {
      const record = result.get(key) ?? { delivered: false, attempts: 0, lastRequestedAt: null };
      record.delivered ||= DELIVERED_OR_PENDING_WAKE_STATUSES.includes(row.status);
      record.attempts += 1;
      if (row.requestedAt && (!record.lastRequestedAt || row.requestedAt > record.lastRequestedAt)) record.lastRequestedAt = row.requestedAt;
      result.set(key, record);
    }
  }
  return result;
}

/**
 * The blocked tasks, among `blockedIssues`, whose current `needs_attention` state already woke a role. The Board's
 * attention list leaves their entry out; every other one stays. STUDIO-0127: a task behind the root of its chain is
 * left out too once the root's state woke a role (the root's notice names it).
 */
export async function listBlockerAttentionRoleWokenIssueIds(db: Db, companyId: string, blockedIssues: Array<{
  id: string; blockedTransitionAt?: Date | null;
  blockerAttention?: BlockerAttentionLike | null;
}>): Promise<Set<string>> {
  const items = blockedIssues.filter(issue => isBlockerAttentionNeedingRole(issue.blockerAttention))
    .map(issue => ({ issue, attention: issue.blockerAttention! }));
  if (items.length === 0) return new Set();
  const states = await readBlockerAttentionStates(db, companyId, items);
  const roots = blockerAttentionChainRoots(states);
  const wakes = await readWakesByKey(db, companyId, [...states.values()]);
  // STUDIO-0131: a state whose blocker owner-attention woke the CEO for counts as a state a role was woken for.
  const ownerWoken = await readOwnerAttentionWokenStateKeys(db, companyId, [...states.values()]);
  const handled = (key: string | undefined) => Boolean(key && (wakes.get(key)?.delivered || ownerWoken.has(key)));
  return new Set([...states.values()].filter(state => handled(state.key)
    || handled(states.get(roots.get(state.issueId) ?? state.issueId)?.key)).map(state => state.issueId));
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

function byIdentifier(a: { identifier: string | null; id: string }, b: { identifier: string | null; id: string }) {
  return (a.identifier ?? "").localeCompare(b.identifier ?? "", "en", { numeric: true }) || a.id.localeCompare(b.id);
}

/** Blocked tasks evaluated together in one company pass (a role's tasks meet in it). */
export const MAX_ISSUES_PER_COMPANY_PASS = 500;
/** Pieces of blocked work and tasks named in full in one notice; the wake still covers all of them. */
const NOTICE_MAX_ITEMS = 18;
const NOTICE_MAX_BEHIND = 10;

/** STUDIO-0127: one state that needs a wake: the root tasks sharing it, and the tasks waiting behind them. */
type WakeUnit = {
  key: string; state: BlockerAttentionState; roots: BlockedIssueRow[]; behind: BlockedIssueRow[];
  candidates: Candidate[]; skipped: Skip[]; next: number;
  outcome: null | "woken" | "failed" | "deferred";
  /** `run.id` is null for a wake the queue kept behind the live run of the task's assignee (STUDIO-0131). */
  woken?: { candidate: Candidate; run: { id: string | null; wakeupRequestId?: string | null }; commentId: string; targetIssueId: string; wakeKey: string };
};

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
  // STUDIO-0127: `woken` counts the roles woken (one wake each); `tasksNamed` the blocked tasks their notices name;
  // `behindRoot` the tasks waiting behind the root of their chain, which wake nobody on their own.
  // STUDIO-0131: `leftToOwnerAttention` counts the roots whose state owner-attention already woke the CEO for.
  const result = { checked: 0, fresh: 0, needsAttention: 0, behindRoot: 0, woken: 0, tasksNamed: 0, alreadyWoken: 0,
    leftToOwnerAttention: 0, ownerDecision: 0, deferred: 0, failed: 0, retryAt: null as number | null };
  const retryAt = (at: number) => { result.retryAt = result.retryAt === null ? at : Math.min(result.retryAt, at); };
  const now = opts.now ?? new Date();
  const graceMs = opts.graceMs ?? BLOCKER_ATTENTION_WAKE_GRACE_MS;
  const maxIssues = opts.maxIssues ?? MAX_ISSUES_PER_PASS;
  const cursorKey = opts.companyId ?? "*";
  const cursor = opts.issueId ? null : companyCursors.get(cursorKey) ?? null;
  const readRows = async (after: string | null) => await db.select(issueFields).from(issues).where(and(
    eq(issues.status, "blocked"), isNull(issues.hiddenAt),
    opts.companyId ? eq(issues.companyId, opts.companyId) : undefined,
    opts.issueId ? eq(issues.id, opts.issueId) : undefined,
    after ? gt(issues.id, after) : undefined,
  )).orderBy(asc(issues.id)).limit(maxIssues) as BlockedIssueRow[];
  let rows = await readRows(cursor);
  // The previous page ended on the last task: this pass starts again from the first one, it is not an empty pass.
  if (cursor && rows.length === 0) rows = await readRows(null);
  const pageFull = rows.length >= maxIssues;
  if (!opts.issueId) {
    if (rows.length >= maxIssues) companyCursors.set(cursorKey, rows.at(-1)!.id);
    else companyCursors.delete(cursorKey);
  }
  if (opts.pacing) {
    const { lastEvaluatedAt, recheckMs } = opts.pacing;
    rows = rows.filter(row => {
      const last = lastEvaluatedAt.get(row.id);
      if (last === undefined || now.getTime() - last >= recheckMs) return true;
      // What this pass came for may be a change since that evaluation: nothing else visits the task again (a change of
      // its blocker comes with one notice), so the evaluation is due once its interval is over.
      retryAt(last + recheckMs);
      return false;
    });
  }
  // Too fresh: the blocker may be set up by the same run. Checked again after the grace period. A task with no
  // recorded blocked transition (older rows) counts from its last change.
  const graceEnd = (row: BlockedIssueRow) => (row.blockedTransitionAt ?? row.updatedAt).getTime() + graceMs;
  const isFresh = (row: BlockedIssueRow) => now.getTime() < graceEnd(row);
  // STUDIO-0127: a task due for evaluation opens the pass of its whole company.
  const triggers = new Map<string, BlockedIssueRow[]>();
  for (const row of rows) if (!isFresh(row)) triggers.set(row.companyId, [...triggers.get(row.companyId) ?? [], row]);
  for (const row of rows) if (isFresh(row) && !triggers.has(row.companyId)) { result.fresh += 1; retryAt(graceEnd(row)); }
  if (pageFull && triggers.size > 0 && !opts.issueId) retryAt(now.getTime());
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

  for (const [companyId, triggerRows] of triggers) {
    const loaded = await db.select(issueFields).from(issues).where(and(
      eq(issues.status, "blocked"), isNull(issues.hiddenAt), eq(issues.companyId, companyId),
    )).orderBy(asc(issues.id)).limit(MAX_ISSUES_PER_COMPANY_PASS) as BlockedIssueRow[];
    const companyRowsById = new Map(loaded.map(row => [row.id, row]));
    for (const row of triggerRows) if (!companyRowsById.has(row.id)) companyRowsById.set(row.id, row);
    const companyRows = [...companyRowsById.values()];
    const live = companyRows.filter(row => !isFresh(row));
    for (const row of companyRows) if (isFresh(row)) { result.fresh += 1; retryAt(graceEnd(row)); }
    result.checked += live.length;
    for (const row of live) opts.pacing?.lastEvaluatedAt.set(row.id, now.getTime());
    // Fresh tasks take part in the chains (a task behind a fresh one waits for it) but wake nobody themselves.
    const attention = await issuesSvc.listBlockerAttention(companyId, companyRows);
    const needingAll = companyRows.filter(row => isBlockerAttentionNeedingRole(attention.get(row.id))).sort(byIdentifier);
    const needing = needingAll.filter(row => !isFresh(row));
    result.needsAttention += needing.length;
    if (needing.length === 0) continue;
    const states = await readBlockerAttentionStates(db, companyId,
      needingAll.map(issue => ({ issue, attention: attention.get(issue.id)! })));
    const rootOf = blockerAttentionChainRoots(states);
    const behindByRoot = new Map<string, BlockedIssueRow[]>();
    const roots: BlockedIssueRow[] = [];
    for (const issue of needingAll) {
      const rootId = rootOf.get(issue.id) ?? issue.id;
      if (rootId === issue.id) { roots.push(issue); continue; }
      behindByRoot.set(rootId, [...behindByRoot.get(rootId) ?? [], issue]);
      if (!isFresh(issue)) result.behindRoot += 1;
    }
    const wakes = await readWakesByKey(db, companyId, roots.map(root => states.get(root.id)!));
    const ownerWoken = await readOwnerAttentionWokenStateKeys(db, companyId, roots.map(root => states.get(root.id)!));
    const companyAgents = await db.select().from(agents).where(eq(agents.companyId, companyId));
    const agentsById = new Map(companyAgents.map(agent => [agent.id, agent]));

    // The roots whose state needs a wake now. Roots sharing a state (the same stuck blocker) are one unit: its
    // candidates are those of its first root, as when the first of them woke the state for all.
    const units = new Map<string, WakeUnit>();
    for (const root of roots) {
      if (isFresh(root)) continue;
      const state = states.get(root.id)!;
      if (blockedIssueNeedsOwnerDecision(root)) { result.ownerDecision += 1; continue; }
      const prior = wakes.get(state.key);
      if (prior?.delivered) { result.alreadyWoken += 1; continue; }
      // STUDIO-0131: owner-attention woke the CEO for this blocker in this state: the CEO has it.
      if (ownerWoken.has(state.key)) { result.leftToOwnerAttention += 1; continue; }
      // Wakes of this state that never held: given up after a few, the Board entry stays.
      if ((prior?.attempts ?? 0) >= MAX_WAKE_ATTEMPTS_PER_STATE) { result.deferred += 1; continue; }
      const lastAttemptAt = Math.max(prior?.lastRequestedAt?.getTime() ?? 0, refusedAt.get(state.key) ?? 0);
      if (lastAttemptAt > 0 && lastAttemptAt + REFUSED_WAKE_RETRY_MS > now.getTime()) {
        result.deferred += 1;
        retryAt(lastAttemptAt + REFUSED_WAKE_RETRY_MS);
        continue;
      }
      if (deps.isSuppressed && await deps.isSuppressed(companyId, root.id)) {
        // The end of a pause hold is not a change of the task: it is looked for.
        result.deferred += 1;
        retryAt(now.getTime() + REFUSED_WAKE_RETRY_MS);
        continue;
      }
      let unit = units.get(state.key);
      if (!unit) {
        const { candidates, skipped } = chooseCandidates(root, state, companyAgents);
        unit = { key: state.key, state, roots: [], behind: [], candidates, skipped, next: 0, outcome: null };
        units.set(state.key, unit);
      }
      unit.roots.push(root);
      unit.behind.push(...behindByRoot.get(root.id) ?? []);
    }

    /**
     * STUDIO-0127: one notice and one wake for one role, naming every unit given to it. The wake lands on the role's
     * own task when rule 1 applies to one of its units (the first such stuck blocker), else on the first blocked task
     * of its list.
     */
    const wakeRole = async (items: Array<{ unit: WakeUnit; candidate: Candidate }>): Promise<"woken" | "refused" | "failed"> => {
      const agent = items[0]!.candidate.agent;
      const primary = items.find(item => item.candidate.rule === "blocker_assignee") ?? items[0]!;
      const target = primary.candidate.target;
      const onBehalfOf = target.responsibleUserId ?? null;
      const stateKeys = [...new Set(items.map(item => item.unit.key))].sort();
      const wakeKey = stateKeys.length === 1 ? stateKeys[0]!
        : `${BLOCKER_ATTENTION_WAKE_REASON}:role:${agent.id}:${digest(stateKeys)}`;
      const readable = new Map<string, boolean>([[target.id, true]]);
      const canReadTask = async (issue: BlockerRow | BlockedIssueRow) => {
        if (!readable.has(issue.id)) readable.set(issue.id, await canRead(agent, onBehalfOf, { ...issue, companyId }));
        return readable.get(issue.id)!;
      };
      const names = async (list: Array<BlockerRow | BlockedIssueRow>) =>
        (await Promise.all(list.slice(0, NOTICE_MAX_BEHIND).map(async issue => label(issue, await canReadTask(issue))))).join(", ")
          + (list.length > NOTICE_MAX_BEHIND ? ` and ${list.length - NOTICE_MAX_BEHIND} more` : "");

      const lines: string[] = [];
      const sections: NoticeMetadataSection[] = [{
        title: "Role woken",
        rows: [
          agentLinkRow("Woken role", { id: agent.id, name: agent.name }),
          keyValueRow("Rule", [...new Set(items.map(item => item.candidate.rule))].join(", ")),
          keyValueRow("State", "needs_attention"),
          keyValueRow("Blocked tasks named", items.reduce((sum, item) => sum + item.unit.roots.length + item.unit.behind.length, 0)),
        ],
      }];
      for (const [index, { unit, candidate }] of items.entries()) {
        const { state } = unit;
        const first = unit.roots[0]!;
        const since = unit.roots.map(root => states.get(root.id)!.blockedSince).filter((at): at is Date => Boolean(at))
          .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
        const blockedLabels = await names(unit.roots);
        const behind = unit.behind.length
          ? ` Also waiting behind ${unit.roots.length > 1 ? "them" : "it"}: ${await names(unit.behind)}.` : "";
        let text: string;
        if (candidate.rule === "blocker_assignee") {
          text = `${label(state.blocker, await canReadTask(state.blocker!))} blocks other work and nothing moves it: it is `
            + `\`${state.blocker!.status}\` and nobody works on it. Blocked behind it: ${blockedLabels} (blocked since ${day(since)}).${behind} `
            + "You are its assignee: start it, hand it to the role that should do it, or close it if it is no longer needed and say so on the blocked tasks.";
        } else {
          const assignee = first.assigneeAgentId ? agentsById.get(first.assigneeAgentId) : undefined;
          const blockerAssignee = state.blocker?.assigneeAgentId ? agentsById.get(state.blocker.assigneeAgentId) : undefined;
          const blockerLabel = state.blocker ? label(state.blocker, await canReadTask(state.blocker)) : "none";
          const as = candidate.rule === "assignee_manager"
            ? `the direct manager of ${assignee?.name ?? "its assignee"}` : "the CEO";
          const why = state.blocker && state.openBlocker
            ? `by ${blockerLabel}, which nothing moves: it is \`${state.blocker.status}\`, `
              + (state.blocker.assigneeAgentId
                ? `its assignee ${blockerAssignee?.name ?? "agent"} cannot be woken (${blockerAssignee?.status ?? "missing"})`
                : state.blocker.assigneeUserId ? "it is assigned to a person" : "nobody is assigned to it")
            : state.blocker
              ? `while its blocker ${blockerLabel} is \`${state.blocker.status}\`: nothing will unblock it`
              : "with no live blocker: nothing will unblock it";
          const todo = state.blocker && state.openBlocker
            ? "get the blocker moving (assign it to a role that can do it, or start it), or re-plan or unblock this task"
            : "unblock it (give it back to its assignee), give it the blocker it really waits on, or close it";
          text = `${blockedLabels} ${unit.roots.length > 1 ? "are" : "is"} blocked since ${day(since)} ${why}.${behind} You are woken as ${as}: ${todo}.`;
        }
        if (index < NOTICE_MAX_ITEMS) {
          lines.push(items.length > 1 ? `${index + 1}. ${text}` : text);
          const rows = [
            keyValueRow("Rule", candidate.rule),
            ...await Promise.all(unit.roots.slice(0, NOTICE_MAX_BEHIND).map(async root =>
              await canReadTask(root) ? issueLinkRow("Blocked task", root) : keyValueRow("Blocked task", "a task you cannot read"))),
            ...(state.blocker ? [await canReadTask(state.blocker) ? issueLinkRow("Blocker", state.blocker) : keyValueRow("Blocker", "a task you cannot read")] : []),
            keyValueRow("Blocked since", day(since)),
            ...await Promise.all(unit.behind.slice(0, NOTICE_MAX_BEHIND).map(async issue =>
              await canReadTask(issue) ? issueLinkRow("Also waiting behind it", issue) : keyValueRow("Also waiting behind it", "a task you cannot read"))),
          ];
          sections.push({ title: items.length > 1 ? `Blocked work ${index + 1}` : "Blocked work", rows });
        }
      }
      if (items.length > NOTICE_MAX_ITEMS) lines.push(`And ${items.length - NOTICE_MAX_ITEMS} more pieces of blocked work, listed in this wake.`);
      const body = `${agent.name}, you are woken once for ${items.length === 1 ? "this blocked work: nothing moves it"
        : `${items.length} pieces of blocked work: nothing moves them`}.\n\n${lines.join("\n\n")}`;

      // STUDIO-0124: a wake of this state refused earlier (a pause, a hold) already wrote its notice to this role on
      // this task: that notice is reused, never written again while the wake waits (production, TR-4654, 1 Dec 2026:
      // « CEO, you are woken once » written three times, at 20:40, 20:50 and 21:01). STUDIO-0127: the state is the
      // role's wake key (its one state, or the set of states it names).
      const [earlier] = await db.select({ id: issueComments.id }).from(agentWakeupRequests)
        .innerJoin(issueComments, and(eq(issueComments.companyId, agentWakeupRequests.companyId),
          sql`${issueComments.id}::text = ${agentWakeupRequests.payload}->>'commentId'`))
        .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agent.id),
          blockerAttentionWakeRow(), eq(agentWakeupRequests.idempotencyKey, wakeKey),
          sql`${agentWakeupRequests.payload}->>'issueId' = ${target.id}`, eq(issueComments.issueId, target.id)))
        .orderBy(desc(agentWakeupRequests.requestedAt)).limit(1);
      let commentId: string;
      if (earlier) commentId = earlier.id;
      else try {
        const comment = await issuesSvc.addComment(target.id, body, {}, {
          authorType: "system",
          presentation: systemNoticePresentation({ tone: "warning", title: BLOCKER_ATTENTION_NOTICE_TITLE }),
          metadata: { version: 1, sections },
        });
        commentId = comment.id;
      } catch {
        return "failed";
      }
      const primaryRoot = primary.unit.roots[0]!;
      const primaryState = primary.unit.state;
      const blockerAttentionWake = {
        key: wakeKey, stateKeys, scope: primaryState.scope, rule: primary.candidate.rule, state: "needs_attention",
        reason: "attention_required",
        blockedIssueId: primaryRoot.id, blockedIssueIdentifier: await canReadTask(primaryRoot) ? primaryRoot.identifier : null,
        blockerIssueId: primaryState.blocker?.id ?? null,
        blockerIssueIdentifier: primaryState.blocker && await canReadTask(primaryState.blocker) ? primaryState.blocker.identifier : null,
        blockerStatus: primaryState.blocker?.status ?? null, blockedSince: states.get(primaryRoot.id)!.blockedSince?.toISOString() ?? null,
        tasks: items.map(({ unit, candidate }) => ({
          key: unit.key, rule: candidate.rule, blockedIssueIds: unit.roots.map(root => root.id),
          blockerIssueId: unit.state.blocker?.id ?? null, behindIssueIds: unit.behind.map(issue => issue.id),
        })),
      };
      try {
        const run = await deps.enqueueWakeup(agent.id, {
          source: "automation", triggerDetail: "system", reason: BLOCKER_ATTENTION_WAKE_REASON,
          payload: { issueId: target.id, commentId, mutation: BLOCKER_ATTENTION_WAKE_REASON, ...blockerAttentionWake },
          idempotencyKey: wakeKey,
          requestedByActorType: "system", requestedByActorId: ACTOR_ID,
          contextSnapshot: {
            issueId: target.id, taskId: target.id, wakeReason: COMMENT_WAKE_REASON, commentId, wakeCommentId: commentId,
            source: "issue.comment", blockerAttentionWake,
          },
          // One role's blocked work per run: merged into another wake, the notice would be the only trace of it.
          allowRunCoalescing: false,
        });
        // STUDIO-0131: no run, but the queue kept the wake behind the live run of the task's assignee: it is admitted
        // and is promoted after that run, never cancelled as a former owner's message.
        const [kept] = run ? [] : await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agent.id),
          eq(agentWakeupRequests.idempotencyKey, wakeKey), eq(agentWakeupRequests.status, "deferred_issue_execution"),
          sql`${agentWakeupRequests.payload}->>'mutation' = ${BLOCKER_ATTENTION_WAKE_REASON}`)).limit(1);
        if (!run && !kept) return "refused";
        const admitted = run ?? { id: null, wakeupRequestId: kept!.id };
        for (const { unit, candidate } of items) {
          unit.outcome = "woken";
          unit.woken = { candidate, run: admitted, commentId, targetIssueId: target.id, wakeKey };
        }
        return "woken";
      } catch {
        // No wake row holds the key: a later pass tries again.
        return "failed";
      }
    };

    // One wake per role: each unit goes to its first candidate that can read its task and was not tried yet in this
    // pass; the units of one role are woken together. A refused role hands its units to their next candidate.
    const tried = new Map<string, "woken" | "refused" | "failed">();
    const open = () => [...units.values()].filter(unit => unit.outcome === null);
    while (open().length > 0) {
      const groups = new Map<string, Array<{ unit: WakeUnit; candidate: Candidate }>>();
      for (const unit of open()) {
        let chosen: Candidate | null = null;
        while (!chosen && unit.next < unit.candidates.length) {
          const candidate = unit.candidates[unit.next]!;
          const earlier = tried.get(candidate.agent.id);
          if (earlier) {
            unit.skipped.push({ rule: candidate.rule, agentId: candidate.agent.id,
              reason: earlier === "woken" ? "woken_this_pass" : earlier === "failed" ? "wake_failed" : "wake_refused" });
            unit.next += 1;
          // A role woken on a task it cannot read would get a run it cannot use.
          } else if (!(await canRead(candidate.agent, candidate.target.responsibleUserId ?? null, { ...candidate.target, companyId }))) {
            unit.skipped.push({ rule: candidate.rule, agentId: candidate.agent.id, reason: "cannot_read_task" });
            unit.next += 1;
          } else chosen = candidate;
        }
        if (!chosen) { unit.outcome = "deferred"; continue; }
        groups.set(chosen.agent.id, [...groups.get(chosen.agent.id) ?? [], { unit, candidate: chosen }]);
      }
      for (const [agentId, items] of groups) {
        const outcome = await wakeRole(items);
        tried.set(agentId, outcome);
        if (outcome === "failed") result.failed += 1;
        else if (outcome === "woken") result.woken += 1;
        for (const { unit, candidate } of items) {
          if (outcome === "refused") {
            unit.skipped.push({ rule: candidate.rule, agentId, reason: "wake_refused" });
            unit.next += 1;
          } else if (outcome === "failed") unit.outcome = "failed";
        }
      }
    }

    for (const unit of units.values()) {
      if (unit.outcome === "woken") {
        const woken = unit.woken!;
        refusedAt.delete(unit.key);
        result.tasksNamed += unit.roots.length + unit.behind.length;
        // One trace per blocked task the wake was sent for; the tasks behind it are named in its details.
        for (const root of unit.roots) {
          await logActivity(db, {
            companyId, actorType: "system", actorId: ACTOR_ID, action: BLOCKER_ATTENTION_ROLE_WOKEN_ACTION,
            entityType: "issue", entityId: root.id, agentId: woken.candidate.agent.id, issueId: root.id,
            details: {
              outcome: "woken", rule: woken.candidate.rule, wokenAgentId: woken.candidate.agent.id,
              wakeupRequestId: woken.run.wakeupRequestId ?? null, runId: woken.run.id, targetIssueId: woken.targetIssueId,
              commentId: woken.commentId, idempotencyKey: unit.key, wakeIdempotencyKey: woken.wakeKey, scope: unit.state.scope,
              blockerIssueId: unit.state.blocker?.id ?? null, blockerStatus: unit.state.blocker?.status ?? null,
              blockedSince: states.get(root.id)!.blockedSince?.toISOString() ?? null,
              behindIssueIds: (behindByRoot.get(root.id) ?? []).map(issue => issue.id), skipped: unit.skipped,
            },
          });
        }
        continue;
      }
      if (unit.outcome === "failed") continue;
      result.deferred += unit.roots.length;
      // A refused wake is tried again once its pause ends; with no candidate, the notice of a role that takes wakes
      // again (its status or its configuration) starts the next pass.
      if (unit.candidates.length > 0) {
        refusedAt.set(unit.key, now.getTime());
        retryAt(now.getTime() + REFUSED_WAKE_RETRY_MS);
      }
      // One row per state and task saying why nobody was woken; the Board entry stays meanwhile.
      for (const root of unit.roots) {
        const [logged] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
          eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, root.id),
          eq(activityLog.action, BLOCKER_ATTENTION_ROLE_WOKEN_ACTION),
          sql`${activityLog.details}->>'idempotencyKey' = ${unit.key}`,
        )).orderBy(desc(activityLog.createdAt)).limit(1);
        if (logged) continue;
        await logActivity(db, {
          companyId, actorType: "system", actorId: ACTOR_ID, action: BLOCKER_ATTENTION_ROLE_WOKEN_ACTION,
          entityType: "issue", entityId: root.id, issueId: root.id,
          details: {
            outcome: "deferred", deferredReason: unit.candidates.length === 0 ? "no_invokable_role" : "wake_refused",
            idempotencyKey: unit.key, scope: unit.state.scope, blockerIssueId: unit.state.blocker?.id ?? null,
            blockerStatus: unit.state.blocker?.status ?? null, blockedSince: states.get(root.id)!.blockedSince?.toISOString() ?? null,
            behindIssueIds: (behindByRoot.get(root.id) ?? []).map(issue => issue.id), skipped: unit.skipped,
          },
        });
      }
    }

  }
  return result;
}
