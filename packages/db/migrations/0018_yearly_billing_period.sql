-- Yearly billing 2026-10-17: every plan and add-on can be paid for 12 months at once with a 10%
-- discount (12 x monthly x 0.9; an add-on unit is rounded to whole roubles: 3 769 RUB).
-- A new enum value cannot be used inside the transaction that adds it, so billing_period
-- becomes text guarded by a CHECK instead of growing the enum.
ALTER TABLE "plan_prices" ALTER COLUMN "billing_period" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "plan_prices" ALTER COLUMN "billing_period" SET DATA TYPE text USING "billing_period"::text;
--> statement-breakpoint
ALTER TABLE "plan_prices" ALTER COLUMN "billing_period" SET DEFAULT 'MONTH';
--> statement-breakpoint
ALTER TABLE "plan_prices" ADD CONSTRAINT "plan_prices_billing_period_check" CHECK ("plan_prices"."billing_period" in ('MONTH', 'YEAR'));
--> statement-breakpoint
ALTER TABLE "integration_slot_prices" ALTER COLUMN "billing_period" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "integration_slot_prices" ALTER COLUMN "billing_period" SET DATA TYPE text USING "billing_period"::text;
--> statement-breakpoint
ALTER TABLE "integration_slot_prices" ALTER COLUMN "billing_period" SET DEFAULT 'MONTH';
--> statement-breakpoint
ALTER TABLE "integration_slot_prices" ADD CONSTRAINT "integration_slot_prices_billing_period_check" CHECK ("integration_slot_prices"."billing_period" in ('MONTH', 'YEAR'));
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ALTER COLUMN "billing_period" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ALTER COLUMN "billing_period" SET DATA TYPE text USING "billing_period"::text;
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ALTER COLUMN "billing_period" SET DEFAULT 'MONTH';
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ADD CONSTRAINT "ai_request_pack_prices_billing_period_check" CHECK ("ai_request_pack_prices"."billing_period" in ('MONTH', 'YEAR'));
--> statement-breakpoint
DROP TYPE "public"."billing_period";
--> statement-breakpoint

-- Approved yearly prices (integer kopecks).
INSERT INTO "plan_prices" (
  "id", "plan_id", "currency", "amount_minor", "billing_period", "active_from", "created_at"
) VALUES
  ('price_start_year_2026_10_17', 'plan_start', 'RUB', 3229200, 'YEAR', '2026-10-17T00:00:00.000Z', now()),
  ('price_business_year_2026_10_17', 'plan_business', 'RUB', 7549200, 'YEAR', '2026-10-17T00:00:00.000Z', now()),
  ('price_pro_year_2026_10_17', 'plan_pro', 'RUB', 16189200, 'YEAR', '2026-10-17T00:00:00.000Z', now())
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "integration_slot_prices" (
  "id", "unit_slots", "currency", "amount_minor", "billing_period", "active_from", "created_at"
) VALUES
  ('slot_price_year_2026_10_17', 1, 'RUB', 376900, 'YEAR', '2026-10-17T00:00:00.000Z', now())
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "ai_request_pack_prices" (
  "id", "unit_requests", "currency", "amount_minor", "billing_period", "active_from", "created_at"
) VALUES
  ('ai_pack_price_year_2026_10_17', 500, 'RUB', 376900, 'YEAR', '2026-10-17T00:00:00.000Z', now())
ON CONFLICT ("id") DO NOTHING;
