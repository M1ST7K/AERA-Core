-- One active Airtable source per workspace and exact base/table path, regardless of
-- consent attempt, label, currency or entity mapping. Different tables and tenants
-- remain independent; disconnected history can be kept without blocking reconnect.
-- The Airtable REST preset always stores resources[0].path = /app.../tbl....
-- Production preflight 2026-11-07: 0 Airtable rows, 0 active collisions.
-- Rollback: DROP INDEX IF EXISTS "connections_active_airtable_table_uq";
CREATE UNIQUE INDEX IF NOT EXISTS "connections_active_airtable_table_uq"
  ON "connections" ("workspace_id", (("config" -> 'resources' -> 0 ->> 'path')))
  WHERE ("config" ->> 'template') = 'airtable'
    AND "status" <> 'disconnected';
