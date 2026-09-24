ALTER TYPE "public"."sync_job_state" ADD VALUE 'dead_lettered' BEFORE 'rate_limited';--> statement-breakpoint
ALTER TABLE "sync_jobs" ADD COLUMN "lease_expires_at" timestamp with time zone;