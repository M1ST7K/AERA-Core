-- Revenue Control billing catalog 2026-10-19.
-- Preserve historical YooKassa/RUB records exactly as stored while allowing new provider/currency
-- identities for subsequent checkouts. Provider enum additions are not used by this migration so
-- PostgreSQL may safely commit them before application code creates TBANK/CLOUDPAYMENTS rows.
ALTER TYPE "public"."payment_provider" ADD VALUE IF NOT EXISTS 'TBANK';
--> statement-breakpoint
ALTER TYPE "public"."payment_provider" ADD VALUE IF NOT EXISTS 'CLOUDPAYMENTS';
--> statement-breakpoint

ALTER TABLE "plan_prices" DROP CONSTRAINT IF EXISTS "plan_prices_currency_check";
--> statement-breakpoint
ALTER TABLE "plan_prices" ADD CONSTRAINT "plan_prices_currency_check" CHECK ("plan_prices"."currency" in ('RUB', 'USD'));
--> statement-breakpoint
ALTER TABLE "integration_slot_prices" DROP CONSTRAINT IF EXISTS "integration_slot_prices_currency_check";
--> statement-breakpoint
ALTER TABLE "integration_slot_prices" ADD CONSTRAINT "integration_slot_prices_currency_check" CHECK ("integration_slot_prices"."currency" in ('RUB', 'USD'));
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" DROP CONSTRAINT IF EXISTS "ai_request_pack_prices_currency_check";
--> statement-breakpoint
ALTER TABLE "ai_request_pack_prices" ADD CONSTRAINT "ai_request_pack_prices_currency_check" CHECK ("ai_request_pack_prices"."currency" in ('RUB', 'USD'));
--> statement-breakpoint
ALTER TABLE "checkout_attempts" DROP CONSTRAINT IF EXISTS "checkout_attempts_currency_check";
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_currency_check" CHECK ("checkout_attempts"."currency" in ('RUB', 'USD'));
--> statement-breakpoint
ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "payments_currency_check";
--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_currency_check" CHECK ("payments"."currency" in ('RUB', 'USD'));
--> statement-breakpoint

-- Price versions in different currencies are independent catalog entries. Existing RUB rows keep
-- their IDs and timestamps; the indexes are widened rather than rewriting rows.
DROP INDEX IF EXISTS "plan_prices_version_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "plan_prices_version_uq" ON "plan_prices" USING btree ("plan_id", "currency", "billing_period", "active_from");
--> statement-breakpoint
DROP INDEX IF EXISTS "plan_prices_lookup_idx";
--> statement-breakpoint
CREATE INDEX "plan_prices_lookup_idx" ON "plan_prices" USING btree ("plan_id", "currency", "billing_period", "active_from");
--> statement-breakpoint

DROP INDEX IF EXISTS "integration_slot_prices_version_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "integration_slot_prices_version_uq" ON "integration_slot_prices" USING btree ("unit_slots", "currency", "billing_period", "active_from");
--> statement-breakpoint
DROP INDEX IF EXISTS "integration_slot_prices_lookup_idx";
--> statement-breakpoint
CREATE INDEX "integration_slot_prices_lookup_idx" ON "integration_slot_prices" USING btree ("unit_slots", "currency", "billing_period", "active_from");
--> statement-breakpoint

DROP INDEX IF EXISTS "ai_request_pack_prices_version_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "ai_request_pack_prices_version_uq" ON "ai_request_pack_prices" USING btree ("unit_requests", "currency", "billing_period", "active_from");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_request_pack_prices_lookup_idx" ON "ai_request_pack_prices" USING btree ("unit_requests", "currency", "billing_period", "active_from");
--> statement-breakpoint

-- Approved global base-plan catalog. USD amounts are integer cents. No FX conversion is involved.
-- No USD add-on row is seeded because no global add-on price has been approved. The proposed
-- +1000 / 990 RUB AI pack is intentionally absent and remains non-sellable.
INSERT INTO "plan_prices" (
  "id", "plan_id", "currency", "amount_minor", "billing_period", "active_from", "created_at"
) VALUES
  ('price_start_month_usd_2026_10_19', 'plan_start', 'USD', 4900, 'MONTH', '2026-10-19T00:00:00.000Z', now()),
  ('price_business_month_usd_2026_10_19', 'plan_business', 'USD', 11900, 'MONTH', '2026-10-19T00:00:00.000Z', now()),
  ('price_pro_month_usd_2026_10_19', 'plan_pro', 'USD', 24900, 'MONTH', '2026-10-19T00:00:00.000Z', now()),
  ('price_start_year_usd_2026_10_19', 'plan_start', 'USD', 52920, 'YEAR', '2026-10-19T00:00:00.000Z', now()),
  ('price_business_year_usd_2026_10_19', 'plan_business', 'USD', 128520, 'YEAR', '2026-10-19T00:00:00.000Z', now()),
  ('price_pro_year_usd_2026_10_19', 'plan_pro', 'USD', 268920, 'YEAR', '2026-10-19T00:00:00.000Z', now())
ON CONFLICT ("id") DO NOTHING;