import { and, desc, eq, or, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { isGovernancePauseStop } from "./governance-pause-stop.js";
import { taskAttemptCondition } from "./task-retry-eligibility.js";

type Run = typeof heartbeatRuns.$inferSelect;
/** What the reading of an agent's latest work needs of a run. */
type WorkRun = Pick<Run, "status" | "startedAt" | "finishedAt" | "updatedAt" | "resultJson">;

/** How many of the agent's latest attempts on a task are read to find its latest work. */
const LATEST_ATTEMPTS_READ = 20;

/**
 * STUDIO-0141: a run cancelled before it ever started, by anything but a pause, that ended no later than an older run
 * of the agent on the task: a duplicate that newer bookkeeping retired while the older run kept working. It did no
 * work, so it does not hide the older run. The codes the official Retry already passes over
 * (`taskAttemptCondition`, task-retry-eligibility.ts) are left out before this rule; it covers the other codes.
 */
function retiredBeforeStart(run: WorkRun) {
  return run.status === "cancelled" && run.startedAt === null && !isGovernancePauseStop(run);
}

const ENDED_STATUSES = ["succeeded", "failed", "cancelled", "timed_out", "interrupted"];
/** When the run ended; a run that has not ended yet ends after any other. */
const endedAt = (run: WorkRun) => run.finishedAt?.getTime()
  ?? (ENDED_STATUSES.includes(run.status) ? run.updatedAt.getTime() : Number.POSITIVE_INFINITY);

/** The latest work among the agent's attempts on one task, the latest attempt first (`latestAgentWorkRunOnTask`). */
function latestWorkOf<T extends WorkRun>(attempts: T[]) {
  let passedOverEndedAt = Number.NEGATIVE_INFINITY;
  for (const run of attempts) {
    if (retiredBeforeStart(run)) {
      passedOverEndedAt = Math.max(passedOverEndedAt, endedAt(run));
      continue;
    }
    // Every newer run passed over ended no later than this one: this run is the agent's latest work on the task.
    // Otherwise a newer run retired after this one ended: the newer one stays the latest attempt, as before.
    return endedAt(run) >= passedOverEndedAt ? run : attempts[0];
  }
  return attempts[0];
}

/**
 * The agent's latest run on the task, as the continuation rules read it: the agent's latest attempt as the official
 * Retry reads it (`taskAttemptCondition`), except that a run retired before it started (see `retiredBeforeStart`) is
 * passed over when an older run ended after it or at the same time. Production, 3 Dec 2026 (TR-3402): run dcffb5c6
 * worked for twenty minutes and a pause cut it; run 2193d8b2, created two seconds after it, was cancelled a minute
 * later without ever starting. The resume read 2193d8b2 as the latest run, wrote nothing for the task, and the task's
 * hold blocked it.
 */
export async function latestAgentWorkRunOnTask(db: Db, input: { companyId: string; agentId: string; issueId: string }) {
  return (await latestAgentRunsOnTask(db, input)).work;
}

/**
 * Both readings of the agent's latest run on the task: `latest`, the latest by creation, any run, and `work`, the
 * latest work (`latestAgentWorkRunOnTask`). A Retry may name either: a Board Retry from the hold of a run retired
 * before it started names that run (STUDIO-0110), the resume of a pause names the run the pause cut (STUDIO-0141).
 */
export async function latestAgentRunsOnTask(db: Db, input: { companyId: string; agentId: string; issueId: string }) {
  const onTask = and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
    or(eq(heartbeatRuns.issueId, input.issueId), eq(heartbeatRuns.nativeIssueId, input.issueId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${input.issueId}`));
  // The database leaves out the runs that are no attempt before the bound applies: a long pause can suppress more
  // repairs than the bound, and they must not hide the run it cut.
  const attempts: Run[] = await db.select().from(heartbeatRuns).where(and(onTask, taskAttemptCondition()))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(LATEST_ATTEMPTS_READ);
  const [latest]: Array<Run | undefined> = await db.select().from(heartbeatRuns).where(onTask)
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
  return { latest, work: latestWorkOf(attempts) };
}

/**
 * STUDIO-0185: `latestAgentWorkRunOnTask` for many tasks at once, each with its own agent, in one read. Only the
 * columns the reading needs, and of the run's result only what says how it was stopped: the owner's feed reads this.
 */
export async function latestAgentWorkRunsOnTasks(db: Db, input: {
  companyId: string; tasks: ReadonlyArray<{ issueId: string; agentId: string }>;
}) {
  const workByIssueId = new Map<string, WorkRun & { createdAt: Date }>();
  if (!input.tasks.length) return workByIssueId;
  const asked = sql`unnest(${sql.param(input.tasks.map((task) => task.issueId))}::uuid[],
    ${sql.param(input.tasks.map((task) => task.agentId))}::uuid[]) as asked_tasks(issue_id, agent_id)`;
  const askedIssueId = sql<string>`"asked_tasks"."issue_id"`;
  const attempt = db.select({
    id: heartbeatRuns.id, status: heartbeatRuns.status, startedAt: heartbeatRuns.startedAt,
    finishedAt: heartbeatRuns.finishedAt, updatedAt: heartbeatRuns.updatedAt, createdAt: heartbeatRuns.createdAt,
    resultJson: sql<Record<string, unknown> | null>`jsonb_build_object('cancellation', ${heartbeatRuns.resultJson}->'cancellation',
      'pauseStop', ${heartbeatRuns.resultJson}->'pauseStop')`.as("stop_json"),
  }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, input.companyId),
    sql`${heartbeatRuns.agentId} = "asked_tasks"."agent_id"`,
    or(sql`${heartbeatRuns.issueId} = ${askedIssueId}`, sql`${heartbeatRuns.nativeIssueId} = ${askedIssueId}`,
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${askedIssueId}::text`),
    taskAttemptCondition()))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(LATEST_ATTEMPTS_READ).as("task_attempt");
  const rows = await db.select({
    issueId: askedIssueId, status: attempt.status, startedAt: attempt.startedAt, finishedAt: attempt.finishedAt,
    updatedAt: attempt.updatedAt, createdAt: attempt.createdAt, resultJson: attempt.resultJson,
  }).from(asked).innerJoinLateral(attempt, sql`true`).orderBy(desc(attempt.createdAt), desc(attempt.id));
  const attemptsByIssueId = new Map<string, typeof rows>();
  for (const row of rows) {
    const attempts = attemptsByIssueId.get(row.issueId);
    if (attempts) attempts.push(row);
    else attemptsByIssueId.set(row.issueId, [row]);
  }
  for (const [issueId, attempts] of attemptsByIssueId) workByIssueId.set(issueId, latestWorkOf(attempts));
  return workByIssueId;
}
