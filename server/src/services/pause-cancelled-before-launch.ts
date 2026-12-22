// STUDIO-0130: a run a pause cancelled while it was still queued, before any launch.
//
// Production, 2 Dec 2026. A pause of all roles at 05:30 UTC, the resume at 05:47: five tasks of the Game Integrator
// (TR-4892, TR-4900, TR-4909, TR-4910, TR-4912) stayed with nobody. Their cut runs were legacy runs queued at
// 04:52-04:53 and never launched: cancelled `agent_paused` (stopReason `paused`), no start, no process, no group, no
// session, no environment lease, only lifecycle events. The resume filed its Retry for each; the continuation gate
// asked for a proof of the stop of a process that never existed (`process_identity_missing`) and kept the request for
// ever, and every later Retry attached to that kept request. The same shape on TR-4376 after an earlier pause.
//
// Such a run has nothing to prove: it is "a run a pause cancelled before any launch" when the pause stopped it (the
// pause route's error code, or a governance pause stop record) AND nothing of an execution was ever retained: never
// claimed (no start: the claim writes it with the controller lease), no process identity, no session, no environment
// lease, no native finalization, and no execution-start event (a process start or identity, an adapter invocation, a
// session, a turn, a provider or tool event, or an adapter's own event). A run that did launch without a recorded
// identity keeps the proof it needs.
import { and, eq, isNull, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { isGovernancePauseStop } from "./governance-pause-stop.js";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";

/** The error code the pause route leaves on the runs it cancels (heartbeat.ts, cancelActiveForAgent). */
const PAUSE_ROUTE_ERROR_CODE = "agent_paused";

export async function isPauseCancelledBeforeLaunchVerified(
  db: Pick<Db, "select">,
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "status" | "runtimeMode" | "errorCode" | "resultJson">,
): Promise<boolean> {
  if (run.status !== "cancelled" || run.runtimeMode !== "legacy") return false;
  if (run.errorCode !== PAUSE_ROUTE_ERROR_CODE && !isGovernancePauseStop(run)) return false;
  const [verified] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id),
    eq(heartbeatRuns.status, "cancelled"), eq(heartbeatRuns.runtimeMode, "legacy"),
    isNull(heartbeatRuns.startedAt), isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId),
    isNull(heartbeatRuns.processStartedAt), isNull(heartbeatRuns.nativeSessionId), isNull(heartbeatRuns.sessionIdAfter),
    sql`not exists (select 1 from ${environmentLeases}
      where ${environmentLeases.companyId} = ${heartbeatRuns.companyId} and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${nativeRunFinalizations}
      where ${nativeRunFinalizations.companyId} = ${heartbeatRuns.companyId} and ${nativeRunFinalizations.runId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${heartbeatRunEvents}
      where ${and(eq(heartbeatRunEvents.companyId, heartbeatRuns.companyId),
        eq(heartbeatRunEvents.runId, heartbeatRuns.id), executionStartedEventPredicate())})`,
  )).limit(1);
  return Boolean(verified);
}
