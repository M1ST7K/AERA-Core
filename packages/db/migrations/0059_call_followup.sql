-- "A call came in, but no deal followed" (ТЗ 6). Calls keep the other party's number as a
-- comparable key, and each workspace may set the hours a call has to become a deal and its own or
-- service numbers. All columns are nullable: old code ignores them, so the migration is safe
-- during a rolling deploy.
-- Rollback: ALTER TABLE "sales_calls" DROP COLUMN IF EXISTS "phone_key"; ALTER TABLE "workspaces"
-- DROP CONSTRAINT IF EXISTS "workspaces_call_followup_hours_range"; ALTER TABLE "workspaces"
-- DROP COLUMN IF EXISTS "call_followup_hours"; ALTER TABLE "workspaces" DROP COLUMN IF EXISTS
-- "call_followup_excluded_phones";
ALTER TABLE "sales_calls" ADD COLUMN IF NOT EXISTS "phone_key" text;
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "call_followup_hours" integer;
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "call_followup_excluded_phones" jsonb;
--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT IF EXISTS "workspaces_call_followup_hours_range";
--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_call_followup_hours_range" CHECK ("workspaces"."call_followup_hours" is null or ("workspaces"."call_followup_hours" >= 1 and "workspaces"."call_followup_hours" <= 168));
