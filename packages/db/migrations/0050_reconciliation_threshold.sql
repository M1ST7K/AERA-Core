-- Per-workspace threshold of the cross-source reconciliation alert. A nullable column (null =
-- the default 20 %): old code ignores it, so the migration is safe during a rolling deploy.
-- Rollback: ALTER TABLE "workspaces" DROP CONSTRAINT IF EXISTS
-- "workspaces_reconciliation_threshold_range"; ALTER TABLE "workspaces" DROP COLUMN IF EXISTS
-- "reconciliation_threshold_percent";
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "reconciliation_threshold_percent" integer;
--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT IF EXISTS "workspaces_reconciliation_threshold_range";
--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_reconciliation_threshold_range" CHECK ("workspaces"."reconciliation_threshold_percent" is null or ("workspaces"."reconciliation_threshold_percent" >= 1 and "workspaces"."reconciliation_threshold_percent" <= 100));
