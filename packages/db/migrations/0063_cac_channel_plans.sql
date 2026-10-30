-- CAC targets per deterministic attribution channel (TZ item 5).
-- Stored as a workspace-owned map because channel keys are dynamic and originate from connected
-- attribution data. Values are base-currency minor units. Application validation allows only
-- positive safe integers.
-- Rollback:
--   ALTER TABLE "workspaces" DROP COLUMN IF EXISTS "cac_channel_plans";
ALTER TABLE "workspaces"
  ADD COLUMN IF NOT EXISTS "cac_channel_plans" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "workspaces"
  DROP CONSTRAINT IF EXISTS "workspaces_cac_channel_plans_object_check";
--> statement-breakpoint
ALTER TABLE "workspaces"
  ADD CONSTRAINT "workspaces_cac_channel_plans_object_check"
  CHECK (jsonb_typeof("cac_channel_plans") = 'object');
