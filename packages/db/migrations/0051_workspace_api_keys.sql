CREATE TABLE IF NOT EXISTS "workspace_api_keys" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "prefix" text NOT NULL,
  "digest_version" text NOT NULL,
  "secret_digest" text NOT NULL,
  "scopes" jsonb NOT NULL,
  "created_by" text NOT NULL,
  "created_at" timestamptz NOT NULL,
  "last_used_at" timestamptz,
  "revoked_at" timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS "workspace_api_keys_digest_unique"
  ON "workspace_api_keys" ("secret_digest");
CREATE INDEX IF NOT EXISTS "workspace_api_keys_workspace_active_idx"
  ON "workspace_api_keys" ("workspace_id", "revoked_at");
CREATE INDEX IF NOT EXISTS "workspace_api_keys_prefix_idx"
  ON "workspace_api_keys" ("prefix");

ALTER TABLE "workspace_api_keys"
  ADD CONSTRAINT "workspace_api_keys_scopes_array_check"
  CHECK (jsonb_typeof("scopes") = 'array');
