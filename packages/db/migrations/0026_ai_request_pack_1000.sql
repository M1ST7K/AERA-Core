-- The AI request pack becomes 1000 requests a month for 990 RUB (approved 2026-10-20).
-- The old 500-request prices close at the same instant the new ones open, so exactly one pack
-- price is active at any time. Yearly = 12 months with the 10% yearly discount, as for plans.
ALTER TABLE "ai_request_pack_prices" DROP CONSTRAINT IF EXISTS "ai_request_pack_prices_unit_check";
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ADD CONSTRAINT "ai_request_pack_prices_unit_check" CHECK ("ai_request_pack_prices"."unit_requests" in (500, 1000));
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ALTER COLUMN "unit_requests" SET DEFAULT 1000;
--> statement-breakpoint
UPDATE "ai_request_pack_prices"
SET "active_until" = '2026-10-20T00:00:00.000Z'
WHERE "unit_requests" = 500 AND "active_until" IS NULL;
--> statement-breakpoint
INSERT INTO "ai_request_pack_prices" (
  "id", "unit_requests", "currency", "amount_minor", "billing_period", "active_from", "created_at"
) VALUES
  ('ai_pack_1000_price_month_2026_10_20', 1000, 'RUB', 99000, 'MONTH', '2026-10-20T00:00:00.000Z', now()),
  ('ai_pack_1000_price_year_2026_10_20', 1000, 'RUB', 1069200, 'YEAR', '2026-10-20T00:00:00.000Z', now())
ON CONFLICT ("id") DO NOTHING;
