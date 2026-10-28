CREATE TABLE IF NOT EXISTS "call_analysis_jobs" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "owner_user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "external_call_id" text NOT NULL,
  "connection_id" text,
  "file_name" text NOT NULL,
  "mime_type" text NOT NULL,
  "recording_bytes" bytea,
  "recording_sha256" text NOT NULL,
  "recording_size" integer NOT NULL,
  "state" text NOT NULL DEFAULT 'recording_available',
  "attempts" integer NOT NULL DEFAULT 0,
  "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
  "lease_owner" text,
  "lease_expires_at" timestamptz,
  "transcript" text,
  "transcript_language" text,
  "transcript_segments" jsonb,
  "analysis" jsonb,
  "error_code" text,
  "legal_basis" text NOT NULL,
  "notice_confirmed_at" timestamptz NOT NULL,
  "retention_days" integer NOT NULL,
  "delete_after" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "completed_at" timestamptz,
  CONSTRAINT "call_analysis_jobs_state_check" CHECK ("state" IN ('recording_available','transcribing','analyzing','succeeded','failed')),
  CONSTRAINT "call_analysis_jobs_legal_basis_check" CHECK ("legal_basis" IN ('consent','contract','legitimate_interest')),
  CONSTRAINT "call_analysis_jobs_retention_check" CHECK ("retention_days" BETWEEN 1 AND 90),
  CONSTRAINT "call_analysis_jobs_recording_size_check" CHECK ("recording_size" BETWEEN 1 AND 26214400)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "call_analysis_workspace_external_unique" ON "call_analysis_jobs" ("workspace_id", "external_call_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_analysis_due_idx" ON "call_analysis_jobs" ("state", "next_attempt_at") WHERE "state" IN ('recording_available','transcribing','analyzing');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "call_analysis_workspace_created_idx" ON "call_analysis_jobs" ("workspace_id", "created_at" DESC);
