import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, companies, issues, type Db } from "@paperclipai/db";
import { BUDGET_PAUSE_STOP_REASON, isGovernancePauseStop } from "./governance-pause-stop.js";
import { parseIssueExecutionState } from "./issue-execution-policy.js";
import { latestAgentWorkRunsOnTasks } from "./latest-agent-run.js";
import { lostWakeAt, wakeLostToPauseBeforeRun } from "./pause-missed-wakes.js";
import { cutForBudget, PAUSE_CUT_LEFT_TO_RESUME_MS } from "./pause-resume-continuation.js";
import type { PauseResumeOperation } from "../modules/agent-lifecycle/index.js";

/**
 * STUDIO-0185: a review whose continuation only waits for a paused or just resumed role asks nothing of the owner.
 * The proof read here is that the pause took the role's work, not that the owner had answered: a review never answered
 * is left out too while its role is in the pause, and comes back after it.
 *
 * An `in_review` task with no maintained path reads "stalled", and the owner's attention feed asks for a decision. A
 * pause makes such a task out of one that was moving: the pause cuts the run that carried the owner's answer, or
 * refuses its wake, and the task waits for the role alone. During a pause of every role, the feed asked the owner
 * again about each of these tasks, and the entries left by themselves once the roles worked again.
 *
 * A review is left to its role while both hold:
 * - the role that carries it (the pending reviewer when it is an agent, else the assignee) is pausing, paused or
 *   resuming, or was made ready less than PAUSE_CUT_LEFT_TO_RESUME_MS ago, by that role's own clock (`liftedAt`):
 *   roles resumed one after the other each have their own window;
 * - that pause took the work: it cut the role's latest run on the task, or lost a wake of the role for the task that
 *   no later run of the role followed. The proof is no older than the pause, nor than a day.
 * Past the window, or with no proof, the entry shows as before: a role that does not act gives the review back to the
 * owner at the next read of the feed. A pause a budget caused is left out: there the owner is the one expected.
 *
 * Only the owner's feed reads this. The review itself stays "stalled" for the task page and the blocker wakes.
 */
const PROOF_MAX_AGE_MS = 24 * 60 * 60_000;
const IN_PAUSE_STATES = ["pausing", "paused", "resuming"];

type Carrier = Pick<typeof agents.$inferSelect, "lifecycleState" | "lifecycleHolds" | "lifecycleOperation" | "pausedAt">
  & { companyPauseReason: string | null };

/** The start of the pause the role is in, or came out of within the window; null when it is in neither case. */
function pauseStartOf(agent: Carrier, now: Date): Date | null {
  if (agent.lifecycleHolds.includes("budget")) return null;
  if (agent.lifecycleHolds.includes("company_paused") && agent.companyPauseReason === "budget") return null;
  if (IN_PAUSE_STATES.includes(agent.lifecycleState)) return agent.pausedAt;
  if (agent.lifecycleState !== "ready") return null;
  const lifted = (agent.lifecycleOperation as PauseResumeOperation | null)?.pauseLifted;
  const pausedAt = new Date(String(lifted?.pausedAt ?? "")), liftedAt = new Date(String(lifted?.liftedAt ?? ""));
  if (!Number.isFinite(pausedAt.getTime()) || !Number.isFinite(liftedAt.getTime())) return null;
  return now.getTime() - liftedAt.getTime() < PAUSE_CUT_LEFT_TO_RESUME_MS ? pausedAt : null;
}

/** Of these tasks, the reviews left to their role. Reads are grouped: at most four, none without a task. */
export async function reviewsLeftToTheirRole(db: Db, input: {
  companyId: string; issueIds: readonly string[]; now?: Date;
}): Promise<Set<string>> {
  const left = new Set<string>();
  const issueIds = [...new Set(input.issueIds)];
  if (!issueIds.length) return left;
  const now = input.now ?? new Date();

  const reviews = await db.select({ id: issues.id, assigneeAgentId: issues.assigneeAgentId, executionState: issues.executionState })
    .from(issues).where(and(eq(issues.companyId, input.companyId), sql`${issues.id} = any(${sql.param(issueIds)}::uuid[])`,
      eq(issues.status, "in_review"), isNull(issues.assigneeUserId)));
  const carried: Array<{ issueId: string; agentId: string }> = [];
  for (const review of reviews) {
    const state = parseIssueExecutionState(review.executionState);
    const participant = state?.status === "pending" ? state.currentParticipant : null;
    if (participant?.type === "user") continue;
    const agentId = participant?.agentId ?? review.assigneeAgentId;
    if (agentId) carried.push({ issueId: review.id, agentId });
  }
  if (!carried.length) return left;

  const carriers = await db.select({ id: agents.id, lifecycleState: agents.lifecycleState, lifecycleHolds: agents.lifecycleHolds,
    lifecycleOperation: agents.lifecycleOperation, pausedAt: agents.pausedAt, companyPauseReason: companies.pauseReason })
    .from(agents).innerJoin(companies, eq(companies.id, agents.companyId))
    .where(and(eq(agents.companyId, input.companyId), inArray(agents.id, [...new Set(carried.map((task) => task.agentId))])));
  // Per role, from when a cut run or a lost wake proves that its pause took the work.
  const provenSince = new Map<string, number>();
  for (const agent of carriers) {
    const pausedAt = pauseStartOf(agent, now);
    if (pausedAt) provenSince.set(agent.id, Math.max(pausedAt.getTime(), now.getTime() - PROOF_MAX_AGE_MS));
  }
  const tasks = carried.filter((task) => provenSince.has(task.agentId));
  if (!tasks.length) return left;

  const wakeIssueId = sql<string>`${agentWakeupRequests.payload}->>'issueId'`;
  const [runs, lostWakes] = await Promise.all([
    latestAgentWorkRunsOnTasks(db, { companyId: input.companyId, tasks }),
    db.select({ issueId: wakeIssueId, agentId: agentWakeupRequests.agentId, status: agentWakeupRequests.status,
      finishedAt: agentWakeupRequests.finishedAt, updatedAt: agentWakeupRequests.updatedAt })
      .from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, input.companyId),
        inArray(agentWakeupRequests.agentId, [...provenSince.keys()]),
        sql`${wakeIssueId} = any(${sql.param(tasks.map((task) => task.issueId))}::text[])`,
        wakeLostToPauseBeforeRun(),
        sql`${agentWakeupRequests.error} is distinct from ${BUDGET_PAUSE_STOP_REASON}`,
        isNotNull(agentWakeupRequests.finishedAt),
        sql`${lostWakeAt} >= ${new Date(Math.min(...provenSince.values())).toISOString()}::timestamptz`)),
  ]);
  // The latest wake each role lost for each task, dated as `lostWakeAt` dates it.
  const wakeKey = (task: { issueId: string; agentId: string }) => `${task.issueId}:${task.agentId}`;
  const lastLost = new Map<string, number>();
  for (const wake of lostWakes) {
    const at = Math.max(wake.finishedAt!.getTime(), wake.status === "skipped" ? wake.updatedAt.getTime() : 0);
    lastLost.set(wakeKey(wake), Math.max(at, lastLost.get(wakeKey(wake)) ?? 0));
  }
  for (const task of tasks) {
    const since = provenSince.get(task.agentId)!;
    const run = runs.get(task.issueId);
    const runCut = run !== undefined && isGovernancePauseStop(run) && !cutForBudget(run)
      && (run.finishedAt ?? run.updatedAt).getTime() >= since;
    const lostAt = lastLost.get(wakeKey(task));
    const wakeLost = lostAt !== undefined && lostAt >= since && (!run || run.createdAt.getTime() <= lostAt);
    if (runCut || wakeLost) left.add(task.issueId);
  }
  return left;
}
