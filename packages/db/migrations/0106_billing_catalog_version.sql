-- AERA 2.0 price list. Every price row names its list; existing rows stay on 2026-10 so current
-- subscriptions keep their terms. No 2026-11 rows are seeded here: the owner starts selling AERA 2.0
-- with the operator script, never by a deploy.
ALTER TABLE "plan_prices" ADD COLUMN IF NOT EXISTS "catalog_version" text DEFAULT '2026-10' NOT NULL;
--> statement-breakpoint
ALTER TABLE "plan_prices" ADD CONSTRAINT "plan_prices_catalog_version_check" CHECK ("plan_prices"."catalog_version" in ('2026-10', '2026-11'));
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ADD COLUMN IF NOT EXISTS "catalog_version" text DEFAULT '2026-10' NOT NULL;
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ADD CONSTRAINT "ai_request_pack_prices_catalog_version_check" CHECK ("ai_request_pack_prices"."catalog_version" in ('2026-10', '2026-11'));
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" DROP CONSTRAINT IF EXISTS "ai_request_pack_prices_unit_check";
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ADD CONSTRAINT "ai_request_pack_prices_unit_check" CHECK ("ai_request_pack_prices"."unit_requests" in (500, 1000, 2000, 5000));
