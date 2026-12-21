// STUDIO-0079: when the ssh outage a failed run belongs to began.
//
// The provider wait of an `ssh` environment lasts 12 hours (../environment-provider-wait.ts). The outage begins at the
// END of the first failed run of the latest consecutive series of the agent's runs on the issue that all failed on the
// ssh lease. It is read from the runs: a run woken by something else in the middle (a comment, a person's Retry) and
// failing the same way carries no saved wait, but it belongs to the same outage and does not restart the clock.
// Cancelled runs and runs that never started are not part of the series and do not end it.
import { and, asc, desc, eq, gt, isNotNull, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE } from "../environment-provider-unavailable-error.js";

type OutageRunRef = Pick<typeof heartbeatRuns.$inferSelect, "companyId" | "agentId" | "createdAt" | "finishedAt" | "contextSnapshot">;

export async function readSshLeaseOutageStart(db: Pick<Db, "select">, run: OutageRunRef): Promise<Date> {
  const issueId = typeof run.contextSnapshot?.issueId === "string" && run.contextSnapshot.issueId ? run.contextSnapshot.issueId : null;
  const scope = and(
    eq(heartbeatRuns.companyId, run.companyId),
    eq(heartbeatRuns.agentId, run.agentId),
    issueId
      ? sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`
      : sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' is null`,
    isNotNull(heartbeatRuns.startedAt),
  );
  const outage = and(
    eq(heartbeatRuns.status, "failed"),
    eq(heartbeatRuns.errorCode, ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE),
    sql`${heartbeatRuns.resultJson} -> 'providerFailure' ->> 'provider' = 'ssh'`,
  );
  const [lastOther] = await db
    .select({ createdAt: heartbeatRuns.createdAt })
    .from(heartbeatRuns)
    .where(and(
      scope,
      sql`not coalesce(${outage}, false)`,
      // A cancelled run says nothing about the link; a live one has not ended.
      notInArray(heartbeatRuns.status, ["cancelled", "queued", "running", "scheduled_retry"]),
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1);
  const [first] = await db
    .select({ createdAt: heartbeatRuns.createdAt, finishedAt: heartbeatRuns.finishedAt })
    .from(heartbeatRuns)
    .where(and(scope, outage, lastOther ? gt(heartbeatRuns.createdAt, lastOther.createdAt) : undefined))
    .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id))
    .limit(1);
  return first?.finishedAt ?? first?.createdAt ?? run.finishedAt ?? run.createdAt;
}
