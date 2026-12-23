import { sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issues } from "./issues.js";

/**
 * STUDIO-0186: a run whose readable content is closed to every reader until the restriction is lifted.
 * The run and its data stay untouched; a lifted row is kept as the record of the gesture.
 */
export const heartbeatRunAccessRestrictions = pgTable(
  "heartbeat_run_access_restrictions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    runId: uuid("run_id").notNull().references(() => heartbeatRuns.id, { onDelete: "cascade" }),
    sourceIssueId: uuid("source_issue_id").references(() => issues.id, { onDelete: "set null" }),
    reason: text("reason").notNull(),
    restrictedByUserId: text("restricted_by_user_id"),
    restrictedByAgentId: uuid("restricted_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    restrictedByRunId: uuid("restricted_by_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    liftedAt: timestamp("lifted_at", { withTimezone: true }),
    liftedByUserId: text("lifted_by_user_id"),
    liftReason: text("lift_reason"),
  },
  (table) => ({
    activeRunIdx: uniqueIndex("heartbeat_run_access_restrictions_active_run_idx")
      .on(table.runId)
      .where(sql`${table.liftedAt} is null`),
    companyIdx: index("heartbeat_run_access_restrictions_company_idx").on(table.companyId, table.createdAt),
  }),
);
