-- Runtime views: runs of one subject and deliveries of one run. Additive; dropping them is safe.
CREATE INDEX IF NOT EXISTS "automation_runs_subject_idx" ON "automation_runs" USING btree ("workspace_id","subject_id","started_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "automation_outbox_run_idx" ON "automation_outbox" USING btree ("run_id");
