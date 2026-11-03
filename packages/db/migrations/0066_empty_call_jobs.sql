-- Empty call jobs: voicemail, rings, dropped and too-short recordings are labelled
-- before STT/LLM. No transcript or invented analysis is stored.
-- Rollback:
--   DELETE FROM "call_analysis_jobs" WHERE "state" = 'empty';
--   ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_recording_check";
--   ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_state_check";
--   ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_empty_reason_check";
--   ALTER TABLE "call_analysis_jobs" ADD CONSTRAINT "call_analysis_jobs_state_check" CHECK ("state" IN ('recording_pending','recording_available','transcribing','analyzing','succeeded','failed'));
--   ALTER TABLE "call_analysis_jobs" ADD CONSTRAINT "call_analysis_jobs_recording_check" CHECK ("state" IN ('recording_pending','failed') OR ("recording_sha256" IS NOT NULL AND "recording_size" IS NOT NULL));
--   ALTER TABLE "call_analysis_jobs" DROP COLUMN IF EXISTS "empty_reason";
--   ALTER TABLE "call_analysis_jobs" DROP COLUMN IF EXISTS "reported_duration_ms";
--   ALTER TABLE "call_analysis_jobs" DROP COLUMN IF EXISTS "telephony_outcome";
ALTER TABLE "call_analysis_jobs" ADD COLUMN IF NOT EXISTS "empty_reason" text;
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ADD COLUMN IF NOT EXISTS "reported_duration_ms" integer;
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ADD COLUMN IF NOT EXISTS "telephony_outcome" text;
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_empty_reason_check";
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ADD CONSTRAINT "call_analysis_jobs_empty_reason_check" CHECK ("empty_reason" IS NULL OR "empty_reason" IN ('too_short','voicemail','rings','dropped'));
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_state_check";
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ADD CONSTRAINT "call_analysis_jobs_state_check" CHECK ("state" IN ('recording_pending','recording_available','transcribing','analyzing','succeeded','failed','empty'));
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" DROP CONSTRAINT IF EXISTS "call_analysis_jobs_recording_check";
--> statement-breakpoint
ALTER TABLE "call_analysis_jobs" ADD CONSTRAINT "call_analysis_jobs_recording_check" CHECK ("state" IN ('recording_pending','failed','empty') OR ("recording_sha256" IS NOT NULL AND "recording_size" IS NOT NULL));
