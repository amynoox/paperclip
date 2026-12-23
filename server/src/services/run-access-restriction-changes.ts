import type { Db } from "@paperclipai/db";
import { agents, heartbeatRunAccessRestrictions, heartbeatRunEvents, heartbeatRuns, issues, providerTraceRecords } from "@paperclipai/db";
import { and, count, desc, eq, isNull } from "drizzle-orm";
import { conflict, notFound } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { TERMINAL_HEARTBEAT_RUN_STATUSES } from "./issues.js";
import { notifyUnsafeWorkspaceExportRecovery } from "./unsafe-workspace-export-notifications.js";

type Actor = {
  actorType: "agent" | "user";
  actorId: string;
  agentId: string | null;
  runId: string | null;
  agentApiKeyId: string | null;
};

/** What a restriction closes, and what it leaves as it was. A receipt states both, so nobody reads more into it. */
export const RUN_RESTRICTION_COVERAGE = {
  closed: [
    "run detail, events and log",
    "workspace operations and their logs",
    "live events of the run",
    "provider trace: read, reveal and download",
    "error, result and next action in the task's run list",
    "failure text on the task, in the inbox, on the agent and in notices written later",
    "answers, summaries and results repeated to later runs",
    "saved tool and API results of the run, for later runs too",
    "comments rebuilt from the run",
    "feedback bundles, decision training examples and customer success inspection",
  ],
  notCovered: [
    "content read, copied or exported before the restriction",
    "comments, documents, attachments and work products the run left on the task",
    "the continuation summary and the provider session a later run may resume",
    "the last error of the agent, as given to installed plugins",
    "approval requests for its tool calls, with their arguments and result, on the task and in the review queue",
    "files left on the machine that ran it",
    "the stored data itself, database backups included",
    "copies held by plugins or outside services",
  ],
} as const;

/**
 * STUDIO-0186: closes and reopens the content of one finished run.
 * Nothing of the run is read, changed or deleted: one row carries the restriction, and lifting it keeps the row.
 */
export function runAccessRestrictionChanges(db: Db) {
  async function receipt(companyId: string, runId: string) {
    const [run] = await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        logBytes: heartbeatRuns.logBytes,
        logSha256: heartbeatRuns.logSha256,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)));
    if (!run) throw notFound("Heartbeat run not found");
    const [history, [events], [trace]] = await Promise.all([
      db.select().from(heartbeatRunAccessRestrictions)
        .where(eq(heartbeatRunAccessRestrictions.runId, runId))
        .orderBy(desc(heartbeatRunAccessRestrictions.createdAt), desc(heartbeatRunAccessRestrictions.id)),
      db.select({ total: count() }).from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId)),
      db.select({
        status: providerTraceRecords.status,
        provider: providerTraceRecords.provider,
        digest: providerTraceRecords.digest,
        expiresAt: providerTraceRecords.expiresAt,
        deletedAt: providerTraceRecords.deletedAt,
      }).from(providerTraceRecords).where(eq(providerTraceRecords.runId, runId)),
    ]);
    return {
      runId,
      runStatus: run.status,
      restricted: history.some((row) => !row.liftedAt),
      history,
      preserved: {
        log: { bytes: run.logBytes, sha256: run.logSha256 },
        events: events?.total ?? 0,
        // A restriction does not extend a trace's own retention: it still expires at this date.
        providerTrace: trace ?? null,
      },
      coverage: RUN_RESTRICTION_COVERAGE,
    };
  }

  return {
    receipt,

    restrict: async (input: {
      companyId: string;
      runId: string;
      reason: string;
      sourceIssueId: string | null;
      actor: Actor;
    }) => {
      const publications: ActivityPublication[] = [];
      const changed = await db.transaction(async (tx) => {
        // Deleting an agent locks its row, then deletes its runs: wait there, in the same order, so that a run is
        // either kept by this restriction or already gone.
        const [owner] = await tx
          .select({ agentId: heartbeatRuns.agentId })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
        if (!owner) throw notFound("Heartbeat run not found");
        await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, owner.agentId)).for("key share");
        // A task's own changes lock the task, then its run: the row below points at this task, so take it first too.
        if (input.sourceIssueId) {
          await tx.select({ id: issues.id }).from(issues)
            .where(and(eq(issues.id, input.sourceIssueId), eq(issues.companyId, input.companyId))).for("key share");
        }
        const [run] = await tx
          .select({ status: heartbeatRuns.status, issueId: heartbeatRuns.issueId })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
          .for("update");
        if (!run) throw notFound("Heartbeat run not found");
        if (!TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status)) {
          throw conflict("Only a finished run can be restricted: stop it first");
        }
        const [row] = await tx
          .insert(heartbeatRunAccessRestrictions)
          .values({
            companyId: input.companyId,
            runId: input.runId,
            sourceIssueId: input.sourceIssueId,
            reason: input.reason,
            restrictedByUserId: input.actor.actorType === "user" ? input.actor.actorId : null,
            restrictedByAgentId: input.actor.agentId,
            restrictedByRunId: input.actor.runId,
          })
          .onConflictDoNothing()
          .returning({ id: heartbeatRunAccessRestrictions.id });
        if (!row) return false;
        // The reason and the task it came from stay on the row: the activity feed has more readers than the receipt.
        await logActivity(tx as unknown as Db, {
          companyId: input.companyId,
          ...input.actor,
          action: "heartbeat_run.access_restricted",
          entityType: "heartbeat_run",
          entityId: input.runId,
          issueId: run.issueId,
          details: { restrictionId: row.id },
        }, publications);
        return true;
      });
      for (const publication of publications) publishActivity(publication);
      return { changed, ...(await receipt(input.companyId, input.runId)) };
    },

    lift: async (input: { companyId: string; runId: string; reason: string; actor: Actor }) => {
      const publications: ActivityPublication[] = [];
      const changed = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(heartbeatRunAccessRestrictions)
          .set({ liftedAt: new Date(), liftedByUserId: input.actor.actorId, liftReason: input.reason })
          .where(and(
            eq(heartbeatRunAccessRestrictions.runId, input.runId),
            eq(heartbeatRunAccessRestrictions.companyId, input.companyId),
            isNull(heartbeatRunAccessRestrictions.liftedAt),
          ))
          .returning({ id: heartbeatRunAccessRestrictions.id });
        if (!row) return false;
        await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId });
        await logActivity(tx as unknown as Db, {
          companyId: input.companyId,
          ...input.actor,
          action: "heartbeat_run.access_restriction_lifted",
          entityType: "heartbeat_run",
          entityId: input.runId,
          details: { restrictionId: row.id },
        }, publications);
        return true;
      });
      for (const publication of publications) publishActivity(publication);
      return { changed, ...(await receipt(input.companyId, input.runId)) };
    },
  };
}
