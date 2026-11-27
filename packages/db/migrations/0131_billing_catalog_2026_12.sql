-- The owner-approved paid price list (2026-12): Start / Business / Pro at 1 490 / 4 990 / 11 990 RUB.
-- Only the list name is allowed here; no 2026-12 rows are seeded. Existing rows stay on their list,
-- so every current subscription keeps its price and terms. Sales move to 2026-12 only when the
-- operator script adds its rows and closes the open 2026-10 RUB plan rows at the same moment.
ALTER TABLE "plan_prices" DROP CONSTRAINT IF EXISTS "plan_prices_catalog_version_check";
--> statement-breakpoint
ALTER TABLE "plan_prices" ADD CONSTRAINT "plan_prices_catalog_version_check" CHECK ("plan_prices"."catalog_version" in ('2026-10', '2026-11', '2026-12'));
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" DROP CONSTRAINT IF EXISTS "ai_request_pack_prices_catalog_version_check";
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ADD CONSTRAINT "ai_request_pack_prices_catalog_version_check" CHECK ("ai_request_pack_prices"."catalog_version" in ('2026-10', '2026-11', '2026-12'));
