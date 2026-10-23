CREATE TABLE "sales_call_tasks" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"body" text,
	"enrollment_id" text,
	CONSTRAINT "sales_call_tasks_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_calls" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"direction" text,
	"outcome" text,
	"duration_seconds" integer,
	"source" text,
	"occurred_at" text,
	CONSTRAINT "sales_calls_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_chat_messages" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"conversation_id" text,
	"body" text,
	"direction" text,
	"delivery" text,
	"acceptance_id" text,
	"accepted_at" text,
	CONSTRAINT "sales_chat_messages_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_conversations" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"channel" text,
	"assignee_user_id" text,
	"auto_close_after_minutes" integer,
	CONSTRAINT "sales_conversations_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_enrollments" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"sequence_id" text,
	"mailbox_id" text,
	"next_step_position" integer,
	"next_due_at" text,
	"unenroll_reason" text,
	CONSTRAINT "sales_enrollments_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_exclusions" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"address" text,
	"reason" text,
	CONSTRAINT "sales_exclusions_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_field_values" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"field_key" text,
	"value" text,
	"playbook_id" text,
	"step_id" text,
	CONSTRAINT "sales_field_values_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_forecast_commit_items" (
	"workspace_id" text NOT NULL,
	"commit_id" text NOT NULL,
	"position" integer NOT NULL,
	"item_id" text NOT NULL,
	CONSTRAINT "sales_forecast_commit_items_workspace_id_commit_id_position_pk" PRIMARY KEY("workspace_id","commit_id","position")
);
--> statement-breakpoint
CREATE TABLE "sales_forecast_commits" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"note" text,
	"category" text,
	CONSTRAINT "sales_forecast_commits_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_forecast_items" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"stage" text,
	"category" text,
	"coverage" text,
	CONSTRAINT "sales_forecast_items_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_goals" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"scope" text,
	"name" text,
	"metric" text,
	CONSTRAINT "sales_goals_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_idempotency" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"request_hash" text,
	"response_status" integer,
	"response_body" text,
	CONSTRAINT "sales_idempotency_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_mailbox_members" (
	"workspace_id" text NOT NULL,
	"mailbox_id" text NOT NULL,
	"position" integer NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "sales_mailbox_members_workspace_id_mailbox_id_position_pk" PRIMARY KEY("workspace_id","mailbox_id","position")
);
--> statement-breakpoint
CREATE TABLE "sales_mailboxes" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"name" text,
	"scope" text,
	"address" text,
	"signature" text,
	CONSTRAINT "sales_mailboxes_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_meeting_users" (
	"workspace_id" text NOT NULL,
	"meeting_id" text NOT NULL,
	"role" text NOT NULL,
	"position" integer NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "sales_meeting_users_workspace_id_meeting_id_role_position_pk" PRIMARY KEY("workspace_id","meeting_id","role","position")
);
--> statement-breakpoint
CREATE TABLE "sales_meetings" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"kind" text,
	"title" text,
	"starts_at" text,
	"ends_at" text,
	"reminder_due_at" text,
	"reminder_status" text,
	CONSTRAINT "sales_meetings_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_message_attachments" (
	"workspace_id" text NOT NULL,
	"message_id" text NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	"byte_size" integer NOT NULL,
	"digest" text NOT NULL,
	CONSTRAINT "sales_message_attachments_workspace_id_message_id_position_pk" PRIMARY KEY("workspace_id","message_id","position")
);
--> statement-breakpoint
CREATE TABLE "sales_message_unresolved" (
	"workspace_id" text NOT NULL,
	"message_id" text NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "sales_message_unresolved_workspace_id_message_id_position_pk" PRIMARY KEY("workspace_id","message_id","position")
);
--> statement-breakpoint
CREATE TABLE "sales_messages" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"mailbox_id" text,
	"recipient" text,
	"subject" text,
	"body" text,
	"thread_id" text,
	"template_id" text,
	"failure_reason" text,
	"acceptance_id" text,
	"accepted_at" text,
	"sequence_enrollment_id" text,
	CONSTRAINT "sales_messages_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_playbook_runs" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"playbook_id" text,
	"step_id" text,
	"field_key" text,
	"before_value" text,
	"after_value" text,
	CONSTRAINT "sales_playbook_runs_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_playbook_steps" (
	"workspace_id" text NOT NULL,
	"playbook_id" text NOT NULL,
	"position" integer NOT NULL,
	"step_id" text NOT NULL,
	"label" text NOT NULL,
	"field_key" text NOT NULL,
	CONSTRAINT "sales_playbook_steps_workspace_id_playbook_id_position_pk" PRIMARY KEY("workspace_id","playbook_id","position")
);
--> statement-breakpoint
CREATE TABLE "sales_playbooks" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"name" text,
	CONSTRAINT "sales_playbooks_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_score_rules" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"target" text,
	"name" text,
	"points" integer,
	"when_field" text,
	"when_equals" text,
	"uncertainty" text,
	CONSTRAINT "sales_score_rules_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_scores" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"target" text,
	"rule_id" text,
	"rule_name" text,
	"points" integer,
	"evidence_field" text,
	"evidence_observed" text,
	"uncertainty" text,
	"source" text,
	"availability" text,
	CONSTRAINT "sales_scores_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_sequence_steps" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"sequence_id" text,
	"position" integer,
	"step_kind" text,
	"delay_minutes" integer,
	"body" text,
	"template_id" text,
	CONSTRAINT "sales_sequence_steps_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_sequences" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"name" text,
	"unenroll_on_reply" boolean DEFAULT false NOT NULL,
	"unenroll_on_meeting" boolean DEFAULT false NOT NULL,
	CONSTRAINT "sales_sequences_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_task_items" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"body" text,
	"enrollment_id" text,
	CONSTRAINT "sales_task_items_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_telephony_configs" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"display_name" text,
	"token_hash" text,
	"channel" text,
	CONSTRAINT "sales_telephony_configs_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_template_variables" (
	"workspace_id" text NOT NULL,
	"template_id" text NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "sales_template_variables_workspace_id_template_id_position_pk" PRIMARY KEY("workspace_id","template_id","position")
);
--> statement-breakpoint
CREATE TABLE "sales_templates" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"name" text,
	"template_kind" text,
	"body" text,
	CONSTRAINT "sales_templates_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "sales_call_tasks" ADD CONSTRAINT "sales_call_tasks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_calls" ADD CONSTRAINT "sales_calls_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_chat_messages" ADD CONSTRAINT "sales_chat_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_conversations" ADD CONSTRAINT "sales_conversations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_enrollments" ADD CONSTRAINT "sales_enrollments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_exclusions" ADD CONSTRAINT "sales_exclusions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_field_values" ADD CONSTRAINT "sales_field_values_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_forecast_commit_items" ADD CONSTRAINT "sales_forecast_commit_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_forecast_commits" ADD CONSTRAINT "sales_forecast_commits_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_forecast_items" ADD CONSTRAINT "sales_forecast_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_goals" ADD CONSTRAINT "sales_goals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_idempotency" ADD CONSTRAINT "sales_idempotency_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_mailbox_members" ADD CONSTRAINT "sales_mailbox_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_mailboxes" ADD CONSTRAINT "sales_mailboxes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_meeting_users" ADD CONSTRAINT "sales_meeting_users_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_meetings" ADD CONSTRAINT "sales_meetings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_message_attachments" ADD CONSTRAINT "sales_message_attachments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_message_unresolved" ADD CONSTRAINT "sales_message_unresolved_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_messages" ADD CONSTRAINT "sales_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_playbook_runs" ADD CONSTRAINT "sales_playbook_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_playbook_steps" ADD CONSTRAINT "sales_playbook_steps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_playbooks" ADD CONSTRAINT "sales_playbooks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_score_rules" ADD CONSTRAINT "sales_score_rules_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_scores" ADD CONSTRAINT "sales_scores_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_sequence_steps" ADD CONSTRAINT "sales_sequence_steps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_sequences" ADD CONSTRAINT "sales_sequences_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_task_items" ADD CONSTRAINT "sales_task_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_telephony_configs" ADD CONSTRAINT "sales_telephony_configs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_template_variables" ADD CONSTRAINT "sales_template_variables_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_templates" ADD CONSTRAINT "sales_templates_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;