-- Client states and churn risk (ТЗ 7): the workspace's own rules. Null means the defaults, so the
-- column is safe for old code during a rolling deploy. Tasks and signals use existing tables.
-- Rollback: ALTER TABLE "workspaces" DROP COLUMN IF EXISTS "client_risk_rules";
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "client_risk_rules" jsonb;
