CREATE TABLE "heartbeat_run_access_restrictions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"source_issue_id" uuid,
	"reason" text NOT NULL,
	"restricted_by_user_id" text,
	"restricted_by_agent_id" uuid,
	"restricted_by_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lifted_at" timestamp with time zone,
	"lifted_by_user_id" text,
	"lift_reason" text
);
--> statement-breakpoint
ALTER TABLE "heartbeat_run_access_restrictions" ADD CONSTRAINT "heartbeat_run_access_restrictions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "heartbeat_run_access_restrictions" ADD CONSTRAINT "heartbeat_run_access_restrictions_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "heartbeat_run_access_restrictions" ADD CONSTRAINT "heartbeat_run_access_restrictions_source_issue_id_issues_id_fk" FOREIGN KEY ("source_issue_id") REFERENCES "public"."issues"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "heartbeat_run_access_restrictions" ADD CONSTRAINT "heartbeat_run_access_restrictions_restricted_by_agent_id_agents_id_fk" FOREIGN KEY ("restricted_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "heartbeat_run_access_restrictions" ADD CONSTRAINT "heartbeat_run_access_restrictions_restricted_by_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("restricted_by_run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "heartbeat_run_access_restrictions_active_run_idx" ON "heartbeat_run_access_restrictions" USING btree ("run_id") WHERE "heartbeat_run_access_restrictions"."lifted_at" is null;--> statement-breakpoint
CREATE INDEX "heartbeat_run_access_restrictions_company_idx" ON "heartbeat_run_access_restrictions" USING btree ("company_id","created_at");