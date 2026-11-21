-- Connection detail reads are isolated by tenant AND source/target in SQL.
-- These ordinary secondary indexes do not alter tenant RLS, credentials or audit immutability.
-- A prior migration has already created the three source metadata tables.
-- Rollback: DROP INDEX IF EXISTS audit_log_workspace_target_idx;
--           DROP INDEX IF EXISTS data_quality_issues_ws_connection_idx;
--           DROP INDEX IF EXISTS cross_link_rules_workspace_from_idx;
CREATE INDEX IF NOT EXISTS "audit_log_workspace_target_idx"
  ON "audit_log" ("workspace_id", "target_type", "target_id", "at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "data_quality_issues_ws_connection_idx"
  ON "data_quality_issues" ("workspace_id", "connection_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cross_link_rules_workspace_from_idx"
  ON "cross_connection_link_rules" ("workspace_id", "from_connection_id");
