import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { CODEX_MAX_TURN_INPUT_CHARS, measureStartInput, type StartInputSize } from "@paperclipai/adapter-utils/start-input-size";
import { agentInstructionsService, deriveBundleState } from "./agent-instructions.js";

export interface IssueStartInputSize {
  /** The run whose recorded context was measured. */
  runId: string;
  runCreatedAt: string;
  agentId: string;
  adapterType: string;
  /** The longest text the engine takes, or null when none is known. */
  engineLimitChars: number | null;
  /** Null when the instructions could not be read: the totals then leave them out. */
  instructionsRead: boolean;
  freshSession: StartInputSize;
  resumedSession: StartInputSize | null;
  /** What a fresh session would send if older history were not shortened. */
  freshSessionUnshortenedChars: number;
}

/**
 * Sizes of the text a start of this task sends to its engine, for the current
 * assignee, from the newest run that recorded the task's history. Read only;
 * it returns counts and never the text.
 */
export async function issueStartInputSize(
  db: Db,
  companyId: string,
  issue: { id: string; assigneeAgentId: string | null },
): Promise<IssueStartInputSize | null> {
  const [run] = await db
    .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, createdAt: heartbeatRuns.createdAt, context: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.issueId, issue.id),
      sql`${heartbeatRuns.contextSnapshot} -> 'paperclipWake' -> 'executionContinuation' ->> 'version' = '1'`,
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1);
  if (!run?.context) return null;
  const [agent] = await db.select().from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, issue.assigneeAgentId ?? run.agentId)));
  if (!agent) return null;
  const instructions = await agentInstructionsService(db)
    .readFile(agent, deriveBundleState(agent).entryFile)
    .then((file) => file.content.length, () => null);
  const context = run.context as Record<string, unknown>;
  const instructionsChars = instructions ?? 0;
  const wake = context.paperclipWake as { executionContinuation?: { resumeDelta?: unknown } };
  return {
    runId: run.id,
    runCreatedAt: run.createdAt.toISOString(),
    agentId: agent.id,
    adapterType: agent.adapterType,
    engineLimitChars: agent.adapterType === "codex_local" ? CODEX_MAX_TURN_INPUT_CHARS : null,
    instructionsRead: instructions !== null,
    freshSession: measureStartInput(context, { resumedSession: false, instructionsChars }),
    resumedSession: wake.executionContinuation?.resumeDelta
      ? measureStartInput(context, { resumedSession: true, instructionsChars }) : null,
    freshSessionUnshortenedChars: measureStartInput(context, {
      resumedSession: false, instructionsChars, maxHistoryChars: Number.MAX_SAFE_INTEGER,
    }).totalChars,
  };
}
