-- A run keeps the workflow definition it started with. A run stopped by unenrollment or by
-- switching its workflow off ends as cancelled; its pending steps end as skipped.
ALTER TABLE "automation_runs" ADD COLUMN IF NOT EXISTS "definition" jsonb;
--> statement-breakpoint
ALTER TABLE "automation_runs" DROP CONSTRAINT IF EXISTS "automation_runs_status_check";
--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_status_check" CHECK ("automation_runs"."status" in ('waiting', 'succeeded', 'failed', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "automation_run_steps" DROP CONSTRAINT IF EXISTS "automation_run_steps_status_check";
--> statement-breakpoint
ALTER TABLE "automation_run_steps" ADD CONSTRAINT "automation_run_steps_status_check" CHECK ("automation_run_steps"."status" in ('queued', 'succeeded', 'failed', 'waiting', 'outbox_pending', 'skipped'));
