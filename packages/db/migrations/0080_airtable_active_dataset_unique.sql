-- Airtable OAuth: the same workspace cannot attach the same base/table twice.
-- Distinct tables and workspaces remain allowed; disconnected history is intentionally retained.
-- This index serializes concurrent OAuth selections at the database commit boundary.
-- Rollback: DROP INDEX IF EXISTS "connections_airtable_active_dataset_uq";
CREATE UNIQUE INDEX IF NOT EXISTS "connections_airtable_active_dataset_uq"
  ON "connections" ("workspace_id", (config #>> '{resources,0,path}'))
  WHERE config->>'template' = 'airtable' AND "status" <> 'disconnected';
