-- Rollback: DROP TABLE IF EXISTS "request_idempotency"; DROP TABLE IF EXISTS "request_rate_windows";
-- Ask question rate limit shared by every API instance: one row per caller per minute window.
CREATE TABLE IF NOT EXISTS "request_rate_windows" (
  "key" text NOT NULL,
  "window_start" timestamp with time zone NOT NULL,
  "count" integer NOT NULL,
  CONSTRAINT "request_rate_windows_key_window_start_pk" PRIMARY KEY ("key", "window_start")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "request_rate_windows_start_idx" ON "request_rate_windows" ("window_start");
--> statement-breakpoint
-- Idempotency keys of chat sends: one outcome per (workspace, key), cleaned up after expiry.
CREATE TABLE IF NOT EXISTS "request_idempotency" (
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "key" text NOT NULL,
  "fingerprint" text NOT NULL,
  "status" text NOT NULL,
  "result" jsonb,
  "created_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "request_idempotency_workspace_id_key_pk" PRIMARY KEY ("workspace_id", "key"),
  CONSTRAINT "request_idempotency_status_check" CHECK ("status" in ('pending', 'done'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "request_idempotency_expires_idx" ON "request_idempotency" ("expires_at");
