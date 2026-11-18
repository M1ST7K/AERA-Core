-- Rollback: ALTER TABLE "workspaces" DROP COLUMN IF EXISTS "main_revenue_source";
-- `all` or a connection id; null means the reader picks the default source.
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "main_revenue_source" text;
