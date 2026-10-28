CREATE TABLE IF NOT EXISTS "max_accounts" (
  "max_user_id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "chat_id" text NOT NULL,
  "username" text,
  "first_name" text,
  "last_name" text,
  "language" text NOT NULL DEFAULT 'ru' CHECK ("language" IN ('ru', 'en')),
  "notifications_enabled" boolean NOT NULL DEFAULT true,
  "digest_enabled" boolean NOT NULL DEFAULT true,
  "critical_alerts_enabled" boolean NOT NULL DEFAULT true,
  "last_alert_fingerprint" text,
  "last_digest_date" text,
  "linked_at" timestamptz NOT NULL,
  "last_seen_at" timestamptz NOT NULL,
  "stopped_at" timestamptz
);
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "max_accounts_user_uq" ON "max_accounts" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "max_accounts_workspace_idx" ON "max_accounts" ("workspace_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "max_link_grants" (
  "token_digest" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "created_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "consumed_at" timestamptz
);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "max_link_grants_user_idx"
  ON "max_link_grants" ("workspace_id", "user_id", "expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "max_link_grants_expiry_idx" ON "max_link_grants" ("expires_at");
--> statement-breakpoint

-- Rollback (manual, after code rollback):
-- DROP TABLE IF EXISTS "max_link_grants";
-- DROP TABLE IF EXISTS "max_accounts";
