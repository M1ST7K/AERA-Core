ALTER TYPE "public"."sync_job_state" ADD VALUE 'dead_lettered';--> statement-breakpoint
ALTER TABLE "sync_jobs" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sync_jobs" ADD COLUMN "lease_owner" text;--> statement-breakpoint
-- Rows claimed before leases existed get the previous implicit 30-minute lease.
UPDATE "sync_jobs" SET "lease_expires_at" = "started_at" + interval '30 minutes' WHERE "state" = 'running';--> statement-breakpoint
-- The unique index below cannot be built while duplicates exist; keep the oldest active job.
UPDATE "sync_jobs" AS j SET "state" = 'cancelled', "error_code" = 'COALESCED', "lease_expires_at" = NULL
  FROM (
    SELECT "id", row_number() OVER (
      PARTITION BY "workspace_id", "connection_id", "kind"
      ORDER BY ("state" = 'running') DESC, "started_at", "id"
    ) AS rn
    FROM "sync_jobs" WHERE "state" in ('queued', 'running', 'rate_limited')
  ) AS d
  WHERE j."id" = d."id" AND d.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX "sync_jobs_one_active_idx" ON "sync_jobs" USING btree ("workspace_id","connection_id","kind") WHERE "sync_jobs"."state" in ('queued', 'running', 'rate_limited');--> statement-breakpoint
CREATE INDEX "sync_jobs_due_idx" ON "sync_jobs" USING btree ("workspace_id","state","next_retry_at");
