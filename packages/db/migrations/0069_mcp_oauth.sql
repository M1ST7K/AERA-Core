-- OAuth 2.1 for the read-only MCP endpoint: sign-in through AERA for ChatGPT / Claude.
-- Secrets are stored only as SHA-256 digests. No existing table changes.
-- Rollback:
--   DROP TABLE IF EXISTS "mcp_oauth_refresh_history";
--   DROP TABLE IF EXISTS "mcp_oauth_grants";
--   DROP TABLE IF EXISTS "mcp_oauth_authorizations";
--   DROP TABLE IF EXISTS "mcp_oauth_clients";
CREATE TABLE IF NOT EXISTS "mcp_oauth_clients" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "redirect_uris" jsonb NOT NULL CHECK (jsonb_typeof("redirect_uris") = 'array'),
  "created_at" timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_oauth_authorizations" (
  "id" text PRIMARY KEY NOT NULL,
  "client_id" text NOT NULL REFERENCES "mcp_oauth_clients"("id") ON DELETE CASCADE,
  "redirect_uri" text NOT NULL,
  "state" text,
  "code_challenge" text NOT NULL,
  "requested_scopes" jsonb NOT NULL CHECK (jsonb_typeof("requested_scopes") = 'array'),
  "resource" text,
  "created_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "decision" text CHECK ("decision" IN ('approved', 'denied')),
  "decided_at" timestamptz,
  "user_id" text,
  "workspace_id" text REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "scopes" jsonb,
  "code_digest" text,
  "code_expires_at" timestamptz,
  "code_used_at" timestamptz,
  "grant_id" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_oauth_authorizations_code_unique"
  ON "mcp_oauth_authorizations" ("code_digest");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_oauth_grants" (
  "id" text PRIMARY KEY NOT NULL,
  "client_id" text NOT NULL REFERENCES "mcp_oauth_clients"("id") ON DELETE CASCADE,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "scopes" jsonb NOT NULL CHECK (jsonb_typeof("scopes") = 'array'),
  "resource" text,
  "access_digest" text NOT NULL,
  "access_expires_at" timestamptz NOT NULL,
  "refresh_digest" text NOT NULL,
  "refresh_expires_at" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL,
  "last_used_at" timestamptz,
  "revoked_at" timestamptz
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_oauth_grants_access_unique"
  ON "mcp_oauth_grants" ("access_digest");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_oauth_grants_refresh_unique"
  ON "mcp_oauth_grants" ("refresh_digest");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_oauth_grants_workspace_idx"
  ON "mcp_oauth_grants" ("workspace_id", "revoked_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_oauth_refresh_history" (
  "digest" text PRIMARY KEY NOT NULL,
  "grant_id" text NOT NULL REFERENCES "mcp_oauth_grants"("id") ON DELETE CASCADE,
  "rotated_at" timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_oauth_refresh_history_grant_idx"
  ON "mcp_oauth_refresh_history" ("grant_id");
