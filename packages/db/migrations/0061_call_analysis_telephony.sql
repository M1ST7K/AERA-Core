-- Call analysis to the end (ТЗ 10): recordings arrive from telephony by link and wait for download,
-- an analysis can belong to a deal, the owner's telephony decision on recording analysis is kept,
-- and call analysis becomes a report slice (the evening report to Telegram or MAX).
-- Rollback (pending rows have no recording, so they are removed first):
--   DELETE FROM "report_subscriptions" WHERE "slice_type" = 'call_analysis';
--   ALTER TABLE "report_subscriptions" DROP CONSTRAINT IF EXISTS "report_subscriptions_slice_type";
--   ALTER TABLE "report_subscriptions" ADD CONSTRAINT "report_subscriptions_slice_type" CHECK ("slice_type" in ('analytics_view', 'saved_dataset', 'native_saved_view'));
--   ALTER TABLE "sales_telephony_configs" DROP COLUMN IF EXISTS "recording_analysis";
--   DROP INDEX IF EXISTS "call_analysis_workspace_deal_idx";
--   DELETE FROM "call_analysis_jobs" WHERE "recording_sha256" IS NULL OR "recording_size" IS NULL;
--   ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_recording_check";
--   ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_pending_url_check";
--   ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_state_check";
--   ALTER TABLE "call_analysis_jobs" ADD CONSTRAINT "call_analysis_jobs_state_check" CHECK ("state" IN ('recording_available','transcribing','analyzing','succeeded','failed'));
--   DROP INDEX IF EXISTS "call_analysis_due_idx";
--   CREATE INDEX IF NOT EXISTS "call_analysis_due_idx" ON "call_analysis_jobs" ("state", "next_attempt_at") WHERE "state" IN ('recording_available','transcribing','analyzing');
--   ALTER TABLE "call_analysis_jobs" ALTER COLUMN "recording_sha256" SET NOT NULL;
--   ALTER TABLE "call_analysis_jobs" ALTER COLUMN "recording_size" SET NOT NULL;
--   ALTER TABLE "call_analysis_jobs" DROP COLUMN IF EXISTS "deal_id";
--   ALTER TABLE "call_analysis_jobs" DROP COLUMN IF EXISTS "recording_url";
ALTER TABLE "call_analysis_jobs" ADD COLUMN IF NOT EXISTS "recording_url" text;
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ADD COLUMN IF NOT EXISTS "deal_id" text;
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ALTER COLUMN "recording_sha256" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ALTER COLUMN "recording_size" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_state_check";
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ADD CONSTRAINT "call_analysis_jobs_state_check" CHECK ("state" IN ('recording_pending','recording_available','transcribing','analyzing','succeeded','failed'));
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_pending_url_check";
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ADD CONSTRAINT "call_analysis_jobs_pending_url_check" CHECK ("state" <> 'recording_pending' OR "recording_url" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_recording_check";
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ADD CONSTRAINT "call_analysis_jobs_recording_check" CHECK ("state" IN ('recording_pending','failed') OR ("recording_sha256" IS NOT NULL AND "recording_size" IS NOT NULL));
--> statement-breakpoint
DROP INDEX IF EXISTS "call_analysis_due_idx";
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_analysis_due_idx" ON "call_analysis_jobs" ("state", "next_attempt_at") WHERE "state" IN ('recording_pending','recording_available','transcribing','analyzing');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_analysis_workspace_deal_idx" ON "call_analysis_jobs" ("workspace_id", "deal_id") WHERE "deal_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "sales_telephony_configs" ADD COLUMN IF NOT EXISTS "recording_analysis" jsonb;
--> statement-breakpoint
ALTER TABLE "report_subscriptions" DROP CONSTRAINT IF EXISTS "report_subscriptions_slice_type";
--> statement-breakpoint
ALTER TABLE "report_subscriptions" ADD CONSTRAINT "report_subscriptions_slice_type" CHECK ("slice_type" in ('analytics_view', 'saved_dataset', 'native_saved_view', 'call_analysis'));
