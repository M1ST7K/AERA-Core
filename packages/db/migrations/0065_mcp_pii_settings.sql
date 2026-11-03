-- MCP personal-data policy. Default (no row) is every field hidden. Tools stay read-only.
-- Rollback:
--   DROP TABLE IF EXISTS "workspace_mcp_pii_settings";
CREATE TABLE IF NOT EXISTS "workspace_mcp_pii_settings" (
  "workspace_id" text PRIMARY KEY NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "fields" jsonb NOT NULL,
  "updated_by" text NOT NULL,
  "updated_at" timestamptz NOT NULL
);
