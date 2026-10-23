CREATE TABLE "automation_enrollment_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"enrollment_id" text NOT NULL,
	"kind" text NOT NULL,
	"actor_id" text NOT NULL,
	"reason" text,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_enrollments" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"state" text NOT NULL,
	"origin" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "automation_enrollments_state_check" CHECK ("automation_enrollments"."state" in ('enrolled', 'unenrolled'))
);
--> statement-breakpoint
CREATE TABLE "automation_form_submissions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"form_id" text NOT NULL,
	"values" jsonb NOT NULL,
	"attribution" jsonb NOT NULL,
	"consent" boolean NOT NULL,
	"lead_id" text NOT NULL,
	"duplicate" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_forms" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"fields" jsonb NOT NULL,
	"layout" jsonb NOT NULL,
	"requested_map" text NOT NULL,
	"workflow_id" text,
	"public_id" text NOT NULL,
	"enabled" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "automation_forms_map_check" CHECK ("automation_forms"."requested_map" in ('lead', 'contact', 'company', 'deal'))
);
--> statement-breakpoint
CREATE TABLE "automation_idempotency" (
	"workspace_id" text NOT NULL,
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"status_code" integer NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_leads" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"source_type" text NOT NULL,
	"source_name" text NOT NULL,
	"status" text NOT NULL,
	"dedup_key" text NOT NULL,
	"assignee_id" text,
	"email" text,
	"phone" text,
	"name" text,
	"attribution" jsonb NOT NULL,
	"fields" jsonb NOT NULL,
	"tags" jsonb NOT NULL,
	"stage" text,
	"submission_id" text,
	"routing_rule_id" text,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "automation_leads_source_check" CHECK ("automation_leads"."source_type" in ('form', 'email', 'telephony', 'chat', 'manual')),
	CONSTRAINT "automation_leads_status_check" CHECK ("automation_leads"."status" in ('new', 'accepted', 'rejected', 'assigned'))
);
--> statement-breakpoint
CREATE TABLE "automation_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"target" text NOT NULL,
	"body_hash" text NOT NULL,
	"payload" text NOT NULL,
	"signed" boolean NOT NULL,
	"attempts" jsonb NOT NULL,
	"run_id" text,
	"step_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "automation_outbox_kind_check" CHECK ("automation_outbox"."kind" in ('webhook', 'email', 'message')),
	CONSTRAINT "automation_outbox_status_check" CHECK ("automation_outbox"."status" in ('pending', 'retrying', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "automation_routing_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean NOT NULL,
	"priority" integer NOT NULL,
	"source_type" text,
	"assignee_id" text,
	"workflow_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "automation_routing_rules_source_check" CHECK ("automation_routing_rules"."source_type" is null or "automation_routing_rules"."source_type" in ('form', 'email', 'telephony', 'chat', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "automation_run_steps" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"run_id" text NOT NULL,
	"position" integer NOT NULL,
	"action_id" text NOT NULL,
	"action_type" text NOT NULL,
	"status" text NOT NULL,
	"failure_reason" text,
	"retry_count" integer NOT NULL,
	"branch_id" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "automation_run_steps_status_check" CHECK ("automation_run_steps"."status" in ('queued', 'succeeded', 'failed', 'waiting', 'outbox_pending'))
);
--> statement-breakpoint
CREATE TABLE "automation_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"enrollment_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"status" text NOT NULL,
	"failure_reason" text,
	"origin" text NOT NULL,
	"confirm" boolean NOT NULL,
	"correlation_id" text,
	"resume_at" timestamp with time zone,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "automation_runs_status_check" CHECK ("automation_runs"."status" in ('waiting', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "automation_settings" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"title" text NOT NULL,
	"assignee_id" text,
	"lead_id" text,
	"status" text NOT NULL,
	"run_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "automation_tasks_status_check" CHECK ("automation_tasks"."status" in ('open', 'done'))
);
--> statement-breakpoint
CREATE TABLE "automation_webhook_secrets" (
	"workspace_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"action_id" text NOT NULL,
	"secret" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_workflows" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean NOT NULL,
	"definition" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "automation_enrollment_events" ADD CONSTRAINT "automation_enrollment_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_enrollment_events" ADD CONSTRAINT "automation_enrollment_events_enrollment_id_automation_enrollments_id_fk" FOREIGN KEY ("enrollment_id") REFERENCES "public"."automation_enrollments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_enrollments" ADD CONSTRAINT "automation_enrollments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_enrollments" ADD CONSTRAINT "automation_enrollments_workflow_id_automation_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."automation_workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_form_submissions" ADD CONSTRAINT "automation_form_submissions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_form_submissions" ADD CONSTRAINT "automation_form_submissions_form_id_automation_forms_id_fk" FOREIGN KEY ("form_id") REFERENCES "public"."automation_forms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_forms" ADD CONSTRAINT "automation_forms_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_idempotency" ADD CONSTRAINT "automation_idempotency_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_leads" ADD CONSTRAINT "automation_leads_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_outbox" ADD CONSTRAINT "automation_outbox_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_routing_rules" ADD CONSTRAINT "automation_routing_rules_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_run_steps" ADD CONSTRAINT "automation_run_steps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_run_steps" ADD CONSTRAINT "automation_run_steps_run_id_automation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."automation_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_workflow_id_automation_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."automation_workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_settings" ADD CONSTRAINT "automation_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_tasks" ADD CONSTRAINT "automation_tasks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_webhook_secrets" ADD CONSTRAINT "automation_webhook_secrets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_webhook_secrets" ADD CONSTRAINT "automation_webhook_secrets_workflow_id_automation_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."automation_workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_workflows" ADD CONSTRAINT "automation_workflows_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "automation_enrollment_events_idx" ON "automation_enrollment_events" USING btree ("workspace_id","enrollment_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_enrollments_active_uq" ON "automation_enrollments" USING btree ("workspace_id","workflow_id","subject_type","subject_id") WHERE "automation_enrollments"."state" = 'enrolled';--> statement-breakpoint
CREATE INDEX "automation_enrollments_workspace_idx" ON "automation_enrollments" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "automation_form_submissions_form_idx" ON "automation_form_submissions" USING btree ("workspace_id","form_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_forms_public_uq" ON "automation_forms" USING btree ("public_id");--> statement-breakpoint
CREATE INDEX "automation_forms_workspace_idx" ON "automation_forms" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_idempotency_uq" ON "automation_idempotency" USING btree ("workspace_id","scope","key");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_leads_dedup_uq" ON "automation_leads" USING btree ("workspace_id","dedup_key");--> statement-breakpoint
CREATE INDEX "automation_leads_queue_idx" ON "automation_leads" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "automation_outbox_workspace_idx" ON "automation_outbox" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "automation_routing_rules_priority_idx" ON "automation_routing_rules" USING btree ("workspace_id","priority");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_run_steps_position_uq" ON "automation_run_steps" USING btree ("run_id","position");--> statement-breakpoint
CREATE INDEX "automation_runs_workspace_idx" ON "automation_runs" USING btree ("workspace_id","started_at");--> statement-breakpoint
CREATE INDEX "automation_runs_waiting_idx" ON "automation_runs" USING btree ("workspace_id","status","resume_at");--> statement-breakpoint
CREATE INDEX "automation_tasks_workspace_idx" ON "automation_tasks" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_webhook_secrets_uq" ON "automation_webhook_secrets" USING btree ("workflow_id","action_id");--> statement-breakpoint
CREATE INDEX "automation_workflows_workspace_idx" ON "automation_workflows" USING btree ("workspace_id","created_at");--> statement-breakpoint
INSERT INTO "automation_settings" ("workspace_id", "enabled", "updated_at")
SELECT "id", true, '2026-10-22T00:00:00.000Z' FROM "workspaces"
ON CONFLICT ("workspace_id") DO NOTHING;