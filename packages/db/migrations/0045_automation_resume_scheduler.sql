-- Unattended resume of due automation runs. The run row stays the durable state; these columns
-- bound retries of a run whose resume throws. Both are additive: NOT NULL DEFAULT 0 is a
-- metadata-only change on PostgreSQL 11+, and old code keeps working without reading them.
ALTER TABLE "automation_runs" ADD COLUMN IF NOT EXISTS "resume_attempts" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "automation_runs" ADD COLUMN IF NOT EXISTS "last_resume_error" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "automation_runs_due_idx" ON "automation_runs" USING btree ("resume_at") WHERE "automation_runs"."status" = 'waiting';
