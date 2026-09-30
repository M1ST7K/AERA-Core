ALTER TYPE "public"."billing_period" ADD VALUE IF NOT EXISTS 'YEAR';
--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "provider_state_updated_at" timestamp with time zone;
--> statement-breakpoint

CREATE TYPE "public"."checkout_attempt_status" AS ENUM(
  'CREATED',
  'PROVIDER_PENDING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'EXPIRED'
);
--> statement-breakpoint
CREATE TYPE "public"."payment_status" AS ENUM(
  'PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'REFUNDED',
  'PARTIALLY_REFUNDED'
);
--> statement-breakpoint
CREATE TYPE "public"."payment_attempt_status" AS ENUM(
  'PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED'
);
--> statement-breakpoint
CREATE TYPE "public"."webhook_event_status" AS ENUM(
  'RECEIVED',
  'PROCESSED',
  'FAILED',
  'IGNORED'
);
--> statement-breakpoint

CREATE TABLE "crm_addon_prices" (
  "id" text PRIMARY KEY NOT NULL,
  "code" text NOT NULL,
  "extra_slots" integer NOT NULL,
  "currency" text NOT NULL,
  "amount_minor" integer NOT NULL,
  "billing_period" "billing_period" NOT NULL,
  "active_from" timestamp with time zone NOT NULL,
  "active_until" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "crm_addon_prices_slots_range" CHECK ("crm_addon_prices"."extra_slots" >= 1 and "crm_addon_prices"."extra_slots" <= 9),
  CONSTRAINT "crm_addon_prices_amount_positive" CHECK ("crm_addon_prices"."amount_minor" > 0),
  CONSTRAINT "crm_addon_prices_interval_valid" CHECK ("crm_addon_prices"."active_until" is null or "crm_addon_prices"."active_until" > "crm_addon_prices"."active_from")
);
--> statement-breakpoint
CREATE INDEX "crm_addon_prices_lookup_idx"
ON "crm_addon_prices" USING btree ("extra_slots", "currency", "billing_period", "active_from");
--> statement-breakpoint
CREATE UNIQUE INDEX "crm_addon_prices_version_unique"
ON "crm_addon_prices" USING btree ("code", "currency", "billing_period", "active_from");
--> statement-breakpoint

ALTER TABLE "subscription_items" ADD COLUMN "addon_price_id" text;
--> statement-breakpoint
ALTER TABLE "subscription_items"
ADD CONSTRAINT "subscription_items_addon_price_id_crm_addon_prices_id_fk"
FOREIGN KEY ("addon_price_id") REFERENCES "public"."crm_addon_prices"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_items"
DROP CONSTRAINT "subscription_items_shape_valid";
--> statement-breakpoint
ALTER TABLE "subscription_items"
ADD CONSTRAINT "subscription_items_shape_valid"
CHECK (
  ("type" = 'BASE_PLAN'
    and "plan_price_id" is not null
    and "addon_price_id" is null
    and "quantity" = 1)
  or
  ("type" = 'CRM_SLOT'
    and "plan_price_id" is null
    and "quantity" <= 10
    and (("quantity" = 1 and "addon_price_id" is null)
      or ("quantity" > 1 and "addon_price_id" is not null)))
);
--> statement-breakpoint

CREATE TABLE "checkout_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "subscription_id" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "request_fingerprint" text NOT NULL,
  "plan_id" text NOT NULL,
  "plan_price_id" text NOT NULL,
  "crm_addon_price_id" text,
  "extra_crm_slots" integer DEFAULT 0 NOT NULL,
  "billing_period" "billing_period" NOT NULL,
  "amount_minor" integer NOT NULL,
  "currency" text NOT NULL,
  "status" "checkout_attempt_status" DEFAULT 'CREATED' NOT NULL,
  "provider" text NOT NULL,
  "provider_session_id" text,
  "redirect_url" text,
  "expires_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "checkout_attempts_extra_crm_slots_valid" CHECK ("checkout_attempts"."extra_crm_slots" in (0, 1, 3, 5, 9)),
  CONSTRAINT "checkout_attempts_amount_positive" CHECK ("checkout_attempts"."amount_minor" > 0)
);
--> statement-breakpoint
ALTER TABLE "checkout_attempts"
ADD CONSTRAINT "checkout_attempts_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checkout_attempts"
ADD CONSTRAINT "checkout_attempts_subscription_id_subscriptions_id_fk"
FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checkout_attempts"
ADD CONSTRAINT "checkout_attempts_plan_id_plans_id_fk"
FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checkout_attempts"
ADD CONSTRAINT "checkout_attempts_plan_price_id_plan_prices_id_fk"
FOREIGN KEY ("plan_price_id") REFERENCES "public"."plan_prices"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checkout_attempts"
ADD CONSTRAINT "checkout_attempts_crm_addon_price_id_crm_addon_prices_id_fk"
FOREIGN KEY ("crm_addon_price_id") REFERENCES "public"."crm_addon_prices"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_attempts_workspace_idempotency_unique"
ON "checkout_attempts" USING btree ("workspace_id", "idempotency_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_attempts_provider_session_unique"
ON "checkout_attempts" USING btree ("provider", "provider_session_id");
--> statement-breakpoint
CREATE INDEX "checkout_attempts_workspace_created_idx"
ON "checkout_attempts" USING btree ("workspace_id", "created_at");
--> statement-breakpoint

CREATE TABLE "payments" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "subscription_id" text NOT NULL,
  "checkout_attempt_id" text,
  "provider" text NOT NULL,
  "provider_payment_id" text NOT NULL,
  "provider_invoice_id" text,
  "amount_minor" integer NOT NULL,
  "currency" text NOT NULL,
  "status" "payment_status" NOT NULL,
  "refunded_amount_minor" integer DEFAULT 0 NOT NULL,
  "document_url" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "paid_at" timestamp with time zone,
  "failed_at" timestamp with time zone,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "payments_amount_positive" CHECK ("payments"."amount_minor" > 0),
  CONSTRAINT "payments_refund_range" CHECK ("payments"."refunded_amount_minor" >= 0 and "payments"."refunded_amount_minor" <= "payments"."amount_minor")
);
--> statement-breakpoint
ALTER TABLE "payments"
ADD CONSTRAINT "payments_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "payments"
ADD CONSTRAINT "payments_subscription_id_subscriptions_id_fk"
FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "payments"
ADD CONSTRAINT "payments_checkout_attempt_id_checkout_attempts_id_fk"
FOREIGN KEY ("checkout_attempt_id") REFERENCES "public"."checkout_attempts"("id")
ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "payments_provider_payment_unique"
ON "payments" USING btree ("provider", "provider_payment_id");
--> statement-breakpoint
CREATE INDEX "payments_workspace_created_idx"
ON "payments" USING btree ("workspace_id", "created_at");
--> statement-breakpoint
CREATE INDEX "payments_subscription_created_idx"
ON "payments" USING btree ("subscription_id", "created_at");
--> statement-breakpoint

CREATE TABLE "payment_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "payment_id" text NOT NULL,
  "provider" text NOT NULL,
  "provider_attempt_id" text NOT NULL,
  "status" "payment_attempt_status" NOT NULL,
  "failure_code" text,
  "started_at" timestamp with time zone NOT NULL,
  "finished_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payment_attempts"
ADD CONSTRAINT "payment_attempts_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "payment_attempts"
ADD CONSTRAINT "payment_attempts_payment_id_payments_id_fk"
FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id")
ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_provider_attempt_unique"
ON "payment_attempts" USING btree ("provider", "provider_attempt_id");
--> statement-breakpoint
CREATE INDEX "payment_attempts_payment_idx"
ON "payment_attempts" USING btree ("payment_id", "started_at");
--> statement-breakpoint

CREATE TABLE "payment_webhook_events" (
  "id" text PRIMARY KEY NOT NULL,
  "provider" text NOT NULL,
  "provider_event_id" text NOT NULL,
  "type" text NOT NULL,
  "payload" jsonb NOT NULL,
  "received_at" timestamp with time zone NOT NULL,
  "processed_at" timestamp with time zone,
  "status" "webhook_event_status" DEFAULT 'RECEIVED' NOT NULL,
  "error" text,
  "attempts" integer DEFAULT 0 NOT NULL,
  CONSTRAINT "payment_webhook_events_attempts_non_negative" CHECK ("payment_webhook_events"."attempts" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "payment_webhook_events_provider_event_unique"
ON "payment_webhook_events" USING btree ("provider", "provider_event_id");
--> statement-breakpoint
CREATE INDEX "payment_webhook_events_status_idx"
ON "payment_webhook_events" USING btree ("status", "received_at");
--> statement-breakpoint

INSERT INTO "plan_prices" (
  "id", "plan_id", "currency", "amount_minor", "billing_period", "active_from"
)
VALUES
  ('price_start_rub_year_20260929', 'plan_start', 'RUB', 2990000, 'YEAR', '2026-09-29T00:00:00.000Z'),
  ('price_business_rub_year_20260929', 'plan_business', 'RUB', 6990000, 'YEAR', '2026-09-29T00:00:00.000Z'),
  ('price_pro_rub_year_20260929', 'plan_pro', 'RUB', 14990000, 'YEAR', '2026-09-29T00:00:00.000Z');
--> statement-breakpoint

INSERT INTO "crm_addon_prices" (
  "id", "code", "extra_slots", "currency", "amount_minor", "billing_period", "active_from"
)
VALUES
  ('crm_addon_plus_1_rub_month_20260929', 'PLUS_1', 1, 'RUB', 149000, 'MONTH', '2026-09-29T00:00:00.000Z'),
  ('crm_addon_plus_3_rub_month_20260929', 'PLUS_3', 3, 'RUB', 349000, 'MONTH', '2026-09-29T00:00:00.000Z'),
  ('crm_addon_plus_5_rub_month_20260929', 'PLUS_5', 5, 'RUB', 499000, 'MONTH', '2026-09-29T00:00:00.000Z'),
  ('crm_addon_up_to_10_rub_month_20260929', 'UP_TO_10', 9, 'RUB', 799000, 'MONTH', '2026-09-29T00:00:00.000Z');
