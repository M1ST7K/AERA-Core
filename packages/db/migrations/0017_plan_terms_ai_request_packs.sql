-- Monetization 2026-10-16: plans include CRMs and AI requests (Start 1/500, Business 3/1500,
-- Pro 10/5000). Extra CRMs and +500 AI request packs are sold monthly at 349 RUB each, with no
-- commercial limit on quantity (999 is a sanity bound per subscription).
-- The enum value is only compared as text below, so adding it in the same transaction is safe.
ALTER TYPE "public"."subscription_item_type" ADD VALUE IF NOT EXISTS 'AI_REQUEST_PACK';
--> statement-breakpoint

CREATE TABLE "ai_request_pack_prices" (
  "id" text PRIMARY KEY NOT NULL,
  "unit_requests" integer DEFAULT 500 NOT NULL,
  "currency" text DEFAULT 'RUB' NOT NULL,
  "amount_minor" integer NOT NULL,
  "billing_period" "billing_period" DEFAULT 'MONTH' NOT NULL,
  "active_from" timestamp with time zone NOT NULL,
  "active_until" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "ai_request_pack_prices_unit_check" CHECK ("ai_request_pack_prices"."unit_requests" = 500),
  CONSTRAINT "ai_request_pack_prices_currency_check" CHECK ("ai_request_pack_prices"."currency" = 'RUB'),
  CONSTRAINT "ai_request_pack_prices_amount_check" CHECK ("ai_request_pack_prices"."amount_minor" > 0),
  CONSTRAINT "ai_request_pack_prices_interval_check" CHECK ("ai_request_pack_prices"."active_until" is null or "ai_request_pack_prices"."active_until" > "ai_request_pack_prices"."active_from")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ai_request_pack_prices_version_uq" ON "ai_request_pack_prices" USING btree ("unit_requests", "billing_period", "active_from");
--> statement-breakpoint

ALTER TABLE "subscription_items" ADD COLUMN "ai_request_pack_price_id" text;
--> statement-breakpoint
ALTER TABLE "subscription_items" ADD CONSTRAINT "subscription_items_ai_request_pack_price_id_ai_request_pack_prices_id_fk" FOREIGN KEY ("ai_request_pack_price_id") REFERENCES "public"."ai_request_pack_prices"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_items" DROP CONSTRAINT "subscription_items_shape_check";
--> statement-breakpoint
ALTER TABLE "subscription_items" ADD CONSTRAINT "subscription_items_shape_check" CHECK (("subscription_items"."type"::text = 'BASE_PLAN' and "subscription_items"."quantity" = 1 and "subscription_items"."plan_price_id" is not null and "subscription_items"."integration_slot_price_id" is null and "subscription_items"."ai_request_pack_price_id" is null) or ("subscription_items"."type"::text = 'CRM_SLOT' and "subscription_items"."quantity" between 1 and 999 and "subscription_items"."plan_price_id" is null and "subscription_items"."integration_slot_price_id" is not null and "subscription_items"."ai_request_pack_price_id" is null) or ("subscription_items"."type"::text = 'AI_REQUEST_PACK' and "subscription_items"."quantity" between 1 and 999 and "subscription_items"."plan_price_id" is null and "subscription_items"."integration_slot_price_id" is null and "subscription_items"."ai_request_pack_price_id" is not null));
--> statement-breakpoint

ALTER TABLE "checkout_attempts" ADD COLUMN "ai_request_pack_price_id" text;
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD COLUMN "ai_request_pack_quantity" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_ai_request_pack_price_id_ai_request_pack_prices_id_fk" FOREIGN KEY ("ai_request_pack_price_id") REFERENCES "public"."ai_request_pack_prices"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checkout_attempts" DROP CONSTRAINT "checkout_attempts_slots_check";
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_slots_check" CHECK ("checkout_attempts"."integration_slot_quantity" between 0 and 999);
--> statement-breakpoint
ALTER TABLE "checkout_attempts" DROP CONSTRAINT "checkout_attempts_slot_price_shape_check";
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_slot_price_shape_check" CHECK (("checkout_attempts"."integration_slot_quantity" = 0 and "checkout_attempts"."integration_slot_price_id" is null) or ("checkout_attempts"."integration_slot_quantity" between 1 and 999 and "checkout_attempts"."integration_slot_price_id" is not null));
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_ai_packs_check" CHECK ("checkout_attempts"."ai_request_pack_quantity" between 0 and 999);
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_ai_pack_price_shape_check" CHECK (("checkout_attempts"."ai_request_pack_quantity" = 0 and "checkout_attempts"."ai_request_pack_price_id" is null) or ("checkout_attempts"."ai_request_pack_quantity" between 1 and 999 and "checkout_attempts"."ai_request_pack_price_id" is not null));
--> statement-breakpoint

CREATE TABLE "ai_request_usage" (
  "workspace_id" text NOT NULL,
  "period_start" timestamp with time zone NOT NULL,
  "period_end" timestamp with time zone NOT NULL,
  "used" integer DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "ai_request_usage_workspace_id_period_start_pk" PRIMARY KEY("workspace_id","period_start"),
  CONSTRAINT "ai_request_usage_used_check" CHECK ("ai_request_usage"."used" >= 0),
  CONSTRAINT "ai_request_usage_period_check" CHECK ("ai_request_usage"."period_end" > "ai_request_usage"."period_start")
);
--> statement-breakpoint
ALTER TABLE "ai_request_usage" ADD CONSTRAINT "ai_request_usage_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint

-- Approved add-on prices (integer kopecks), versioned like plan prices.
INSERT INTO "integration_slot_prices" (
  "id", "unit_slots", "currency", "amount_minor", "billing_period", "active_from", "created_at"
) VALUES
  ('slot_price_month_2026_10_16', 1, 'RUB', 34900, 'MONTH', '2026-10-16T00:00:00.000Z', now())
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "ai_request_pack_prices" (
  "id", "unit_requests", "currency", "amount_minor", "billing_period", "active_from", "created_at"
) VALUES
  ('ai_pack_price_month_2026_10_16', 500, 'RUB', 34900, 'MONTH', '2026-10-16T00:00:00.000Z', now())
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint

-- Paid workspaces get the business-connection limit of their plan plus bought CRMs.
-- Operator-granted workspaces (max = 2147483647) keep their grant.
UPDATE "workspaces" AS w
SET
  "max_business_connections" = terms."max_connections",
  "expected_business_sources" = CASE
    WHEN w."expected_business_sources" IS NULL THEN NULL
    ELSE least(w."expected_business_sources", terms."max_connections")
  END
FROM (
  SELECT
    s."workspace_id",
    (CASE p."code" WHEN 'START' THEN 1 WHEN 'BUSINESS' THEN 3 WHEN 'PRO' THEN 10 END)
      + coalesce(si."quantity", 0) AS "max_connections"
  FROM "subscriptions" s
  JOIN "plans" p ON p."id" = s."plan_id"
  LEFT JOIN "subscription_items" si
    ON si."subscription_id" = s."id" AND si."type"::text = 'CRM_SLOT'
  WHERE s."status" IN ('ACTIVE', 'PAST_DUE', 'GRACE_PERIOD')
) AS terms
WHERE w."id" = terms."workspace_id"
  AND w."max_business_connections" <> 2147483647
  AND terms."max_connections" IS NOT NULL;
