-- «Цепочки»: follow-up sequences sent from managers' own mailboxes.
CREATE TABLE IF NOT EXISTS "outreach_sequences" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"name" text NOT NULL,
	"status" text NOT NULL,
	"steps" jsonb NOT NULL,
	"stop_on_reply" boolean NOT NULL,
	"stop_on_meeting" boolean NOT NULL,
	"send_window" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outreach_sequences_ws_idx" ON "outreach_sequences" ("workspace_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "outreach_enrollments" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"sequence_id" text NOT NULL,
	"contact_id" text NOT NULL,
	"deal_id" text,
	"email" text NOT NULL,
	"sender_user_id" text NOT NULL,
	"status" text NOT NULL,
	"stop_reason" text,
	"next_step" integer NOT NULL,
	"next_at" timestamp with time zone,
	"thread_message_id" text,
	"thread_subject" text,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outreach_enrollments_seq_idx" ON "outreach_enrollments" ("workspace_id", "sequence_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outreach_enrollments_due_idx" ON "outreach_enrollments" ("status", "next_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outreach_enrollments_contact_idx" ON "outreach_enrollments" ("workspace_id", "contact_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "outreach_step_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"sequence_id" text NOT NULL,
	"enrollment_id" text NOT NULL,
	"step_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"sender_user_id" text NOT NULL,
	"mail_message_id" text,
	"task_id" text,
	"error" text,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "outreach_step_runs_once_uq" ON "outreach_step_runs" ("enrollment_id", "step_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outreach_step_runs_seq_idx" ON "outreach_step_runs" ("workspace_id", "sequence_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outreach_step_runs_sender_idx" ON "outreach_step_runs" ("sender_user_id", "at");
