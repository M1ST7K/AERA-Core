CREATE TABLE IF NOT EXISTS "workspace_api_keys" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "prefix" text NOT NULL,
  "digest_version" text NOT NULL,
  "secret_digest" text NOT NULL,
  "scopes" jsonb NOT NULL CHECK (jsonb_typeof("scopes") = 'array'),
  "created_by" text NOT NULL,
  "created_at" timestamptz NOT NULL,
  "last_used_at" timestamptz,
  "revoked_at" timestamptz
);
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "workspace_api_keys_digest_unique"
  ON "workspace_api_keys" ("secret_digest");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_api_keys_workspace_active_idx"
  ON "workspace_api_keys" ("workspace_id", "revoked_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_api_keys_prefix_idx"
  ON "workspace_api_keys" ("prefix");
