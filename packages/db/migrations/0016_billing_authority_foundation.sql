CREATE TYPE "public"."billing_period" AS ENUM('MONTH');
--> statement-breakpoint
CREATE TYPE "public"."subscription_status" AS ENUM('NONE', 'TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE_PERIOD', 'CANCELED', 'EXPIRED');
--> statement-breakpoint
CREATE TYPE "public"."subscription_item_type" AS ENUM('BASE_PLAN', 'CRM_SLOT');
--> statement-breakpoint
CREATE TYPE "public"."checkout_attempt_status" AS ENUM('CREATED', 'PROVIDER_PENDING', 'SUCCEEDED', 'FAILED', 'CANCELED');
--> statement-breakpoint
CREATE TYPE "public"."payment_status" AS ENUM('PENDING', 'SUCCEEDED', 'FAILED', 'PARTIALLY_REFUNDED', 'REFUNDED');
--> statement-breakpoint
CREATE TYPE "public"."payment_attempt_status" AS ENUM('PENDING', 'SUCCEEDED', 'FAILED');
--> statement-breakpoint
CREATE TYPE "public"."payment_webhook_event_status" AS ENUM('RECEIVED', 'PROCESSED', 'FAILED');
--> statement-breakpoint
CREATE TYPE "public"."payment_provider" AS ENUM('YOOKASSA');
--> statement-breakpoint

CREATE TABLE "plans" (
  "id" text PRIMARY KEY NOT NULL,
  "code" text NOT NULL,
  "name" text NOT NULL,
  "active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "plans_code_uq" ON "plans" USING btree ("code");
--> statement-breakpoint
CREATE INDEX "plans_active_idx" ON "plans" USING btree ("active");
--> statement-breakpoint

CREATE TABLE "plan_prices" (
  "id" text PRIMARY KEY NOT NULL,
  "plan_id" text NOT NULL,
  "currency" text DEFAULT 'RUB' NOT NULL,
  "amount_minor" integer NOT NULL,
  "billing_period" "billing_period" DEFAULT 'MONTH' NOT NULL,
  "active_from" timestamp with time zone NOT NULL,
  "active_until" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "plan_prices_currency_check" CHECK ("plan_prices"."currency" = 'RUB'),
  CONSTRAINT "plan_prices_amount_check" CHECK ("plan_prices"."amount_minor" > 0),
  CONSTRAINT "plan_prices_interval_check" CHECK ("plan_prices"."active_until" is null or "plan_prices"."active_until" > "plan_prices"."active_from")
);
--> statement-breakpoint
ALTER TABLE "plan_prices" ADD CONSTRAINT "plan_prices_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "plan_prices_version_uq" ON "plan_prices" USING btree ("plan_id", "billing_period", "active_from");
--> statement-breakpoint
CREATE INDEX "plan_prices_lookup_idx" ON "plan_prices" USING btree ("plan_id", "billing_period", "active_from");
--> statement-breakpoint

CREATE TABLE "integration_slot_prices" (
  "id" text PRIMARY KEY NOT NULL,
  "unit_slots" integer DEFAULT 1 NOT NULL,
  "currency" text DEFAULT 'RUB' NOT NULL,
  "amount_minor" integer NOT NULL,
  "billing_period" "billing_period" DEFAULT 'MONTH' NOT NULL,
  "active_from" timestamp with time zone NOT NULL,
  "active_until" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "integration_slot_prices_unit_check" CHECK ("integration_slot_prices"."unit_slots" = 1),
  CONSTRAINT "integration_slot_prices_currency_check" CHECK ("integration_slot_prices"."currency" = 'RUB'),
  CONSTRAINT "integration_slot_prices_amount_check" CHECK ("integration_slot_prices"."amount_minor" > 0),
  CONSTRAINT "integration_slot_prices_interval_check" CHECK ("integration_slot_prices"."active_until" is null or "integration_slot_prices"."active_until" > "integration_slot_prices"."active_from")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "integration_slot_prices_version_uq" ON "integration_slot_prices" USING btree ("unit_slots", "billing_period", "active_from");
--> statement-breakpoint
CREATE INDEX "integration_slot_prices_lookup_idx" ON "integration_slot_prices" USING btree ("unit_slots", "billing_period", "active_from");
--> statement-breakpoint

CREATE TABLE "subscriptions" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "plan_id" text,
  "status" "subscription_status" DEFAULT 'NONE' NOT NULL,
  "current_period_start" timestamp with time zone,
  "current_period_end" timestamp with time zone,
  "trial_start" timestamp with time zone,
  "trial_end" timestamp with time zone,
  "cancel_at_period_end" boolean DEFAULT false NOT NULL,
  "canceled_at" timestamp with time zone,
  "provider" "payment_provider",
  "provider_customer_id" text,
  "provider_subscription_id" text,
  "provider_state_updated_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "subscriptions_period_check" CHECK ("subscriptions"."current_period_end" is null or "subscriptions"."current_period_start" is not null),
  CONSTRAINT "subscriptions_period_order_check" CHECK ("subscriptions"."current_period_end" is null or "subscriptions"."current_period_end" > "subscriptions"."current_period_start"),
  CONSTRAINT "subscriptions_trial_check" CHECK (("subscriptions"."trial_start" is null and "subscriptions"."trial_end" is null) or ("subscriptions"."trial_start" is not null and "subscriptions"."trial_end" > "subscriptions"."trial_start"))
);
--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "subscriptions_workspace_uq" ON "subscriptions" USING btree ("workspace_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "subscriptions_provider_subscription_uq" ON "subscriptions" USING btree ("provider", "provider_subscription_id") WHERE "provider_subscription_id" is not null;
--> statement-breakpoint
CREATE INDEX "subscriptions_status_idx" ON "subscriptions" USING btree ("status");
--> statement-breakpoint

CREATE TABLE "subscription_items" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "subscription_id" text NOT NULL,
  "type" "subscription_item_type" NOT NULL,
  "plan_price_id" text,
  "integration_slot_price_id" text,
  "quantity" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "subscription_items_shape_check" CHECK (("subscription_items"."type" = 'BASE_PLAN' and "subscription_items"."quantity" = 1 and "subscription_items"."plan_price_id" is not null and "subscription_items"."integration_slot_price_id" is null) or ("subscription_items"."type" = 'CRM_SLOT' and "subscription_items"."quantity" between 1 and 10 and "subscription_items"."plan_price_id" is null and "subscription_items"."integration_slot_price_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "subscription_items" ADD CONSTRAINT "subscription_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_items" ADD CONSTRAINT "subscription_items_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_items" ADD CONSTRAINT "subscription_items_plan_price_id_plan_prices_id_fk" FOREIGN KEY ("plan_price_id") REFERENCES "public"."plan_prices"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_items" ADD CONSTRAINT "subscription_items_integration_slot_price_id_integration_slot_prices_id_fk" FOREIGN KEY ("integration_slot_price_id") REFERENCES "public"."integration_slot_prices"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_items_type_uq" ON "subscription_items" USING btree ("subscription_id", "type");
--> statement-breakpoint
CREATE INDEX "subscription_items_workspace_idx" ON "subscription_items" USING btree ("workspace_id");
--> statement-breakpoint

CREATE TABLE "checkout_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "subscription_id" text,
  "provider" "payment_provider" NOT NULL,
  "idempotency_key" text NOT NULL,
  "request_fingerprint" text NOT NULL,
  "status" "checkout_attempt_status" DEFAULT 'CREATED' NOT NULL,
  "plan_price_id" text NOT NULL,
  "integration_slot_price_id" text,
  "integration_slot_quantity" integer DEFAULT 0 NOT NULL,
  "amount_minor" integer NOT NULL,
  "currency" text DEFAULT 'RUB' NOT NULL,
  "provider_checkout_id" text,
  "provider_confirmation_url" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "checkout_attempts_slots_check" CHECK ("checkout_attempts"."integration_slot_quantity" between 0 and 10),
  CONSTRAINT "checkout_attempts_slot_price_shape_check" CHECK (("checkout_attempts"."integration_slot_quantity" = 0 and "checkout_attempts"."integration_slot_price_id" is null) or ("checkout_attempts"."integration_slot_quantity" between 1 and 10 and "checkout_attempts"."integration_slot_price_id" is not null)),
  CONSTRAINT "checkout_attempts_amount_check" CHECK ("checkout_attempts"."amount_minor" > 0),
  CONSTRAINT "checkout_attempts_currency_check" CHECK ("checkout_attempts"."currency" = 'RUB')
);
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_plan_price_id_plan_prices_id_fk" FOREIGN KEY ("plan_price_id") REFERENCES "public"."plan_prices"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_integration_slot_price_id_integration_slot_prices_id_fk" FOREIGN KEY ("integration_slot_price_id") REFERENCES "public"."integration_slot_prices"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_attempts_idempotency_uq" ON "checkout_attempts" USING btree ("workspace_id", "idempotency_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_attempts_provider_checkout_uq" ON "checkout_attempts" USING btree ("provider", "provider_checkout_id") WHERE "provider_checkout_id" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_attempts_one_open_uq" ON "checkout_attempts" USING btree ("workspace_id") WHERE "status" in ('CREATED', 'PROVIDER_PENDING');
--> statement-breakpoint
CREATE INDEX "checkout_attempts_status_idx" ON "checkout_attempts" USING btree ("status");
--> statement-breakpoint

CREATE TABLE "payments" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "subscription_id" text NOT NULL,
  "checkout_attempt_id" text,
  "provider" "payment_provider" NOT NULL,
  "provider_payment_id" text NOT NULL,
  "status" "payment_status" NOT NULL,
  "amount_minor" integer NOT NULL,
  "currency" text DEFAULT 'RUB' NOT NULL,
  "refunded_amount_minor" integer DEFAULT 0 NOT NULL,
  "paid_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "payments_amount_check" CHECK ("payments"."amount_minor" > 0),
  CONSTRAINT "payments_currency_check" CHECK ("payments"."currency" = 'RUB'),
  CONSTRAINT "payments_refund_check" CHECK ("payments"."refunded_amount_minor" >= 0 and "payments"."refunded_amount_minor" <= "payments"."amount_minor")
);
--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_checkout_attempt_id_checkout_attempts_id_fk" FOREIGN KEY ("checkout_attempt_id") REFERENCES "public"."checkout_attempts"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "payments_provider_payment_uq" ON "payments" USING btree ("provider", "provider_payment_id");
--> statement-breakpoint
CREATE INDEX "payments_workspace_created_idx" ON "payments" USING btree ("workspace_id", "created_at");
--> statement-breakpoint

CREATE TABLE "payment_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "payment_id" text NOT NULL,
  "provider_attempt_id" text NOT NULL,
  "status" "payment_attempt_status" NOT NULL,
  "provider_state" text NOT NULL,
  "occurred_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_provider_attempt_uq" ON "payment_attempts" USING btree ("provider_attempt_id");
--> statement-breakpoint

CREATE TABLE "payment_webhook_events" (
  "id" text PRIMARY KEY NOT NULL,
  "provider" "payment_provider" NOT NULL,
  "provider_event_id" text NOT NULL,
  "payload_hash" text NOT NULL,
  "payload" jsonb NOT NULL,
  "status" "payment_webhook_event_status" DEFAULT 'RECEIVED' NOT NULL,
  "event_type" text NOT NULL,
  "occurred_at" timestamp with time zone NOT NULL,
  "processed_at" timestamp with time zone,
  "failure_code" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "payment_webhook_events_provider_event_uq" ON "payment_webhook_events" USING btree ("provider", "provider_event_id");
--> statement-breakpoint
CREATE INDEX "payment_webhook_events_status_idx" ON "payment_webhook_events" USING btree ("status", "created_at");
--> statement-breakpoint

-- Canonical public plan catalog. Amounts are integer kopecks and are versioned rather than
-- rewritten in place. Integration-slot prices are deliberately not seeded until approved.
INSERT INTO "plans" ("id", "code", "name", "active", "created_at", "updated_at") VALUES
  ('plan_start', 'START', 'Start', true, now(), now()),
  ('plan_business', 'BUSINESS', 'Business', true, now(), now()),
  ('plan_pro', 'PRO', 'Pro', true, now(), now())
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "plan_prices" (
  "id", "plan_id", "currency", "amount_minor", "billing_period", "active_from", "created_at"
) VALUES
  ('price_start_month_2026_10_11', 'plan_start', 'RUB', 299000, 'MONTH', '2026-10-11T00:00:00.000Z', now()),
  ('price_business_month_2026_10_11', 'plan_business', 'RUB', 699000, 'MONTH', '2026-10-11T00:00:00.000Z', now()),
  ('price_pro_month_2026_10_11', 'plan_pro', 'RUB', 1499000, 'MONTH', '2026-10-11T00:00:00.000Z', now())
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint

-- TrialGrant remains trial authority. Billing mirrors it so commercial state has one durable
-- subscription row without allowing a later trial to downgrade an already paid subscription.
INSERT INTO "subscriptions" (
  "id", "workspace_id", "plan_id", "status", "trial_start", "trial_end", "created_at", "updated_at"
)
SELECT
  'sub_trial_' || md5(tg."workspace_id"),
  tg."workspace_id",
  null,
  CASE WHEN tg."expires_at" > now() THEN 'TRIALING'::"subscription_status" ELSE 'EXPIRED'::"subscription_status" END,
  tg."granted_at",
  tg."expires_at",
  tg."granted_at",
  now()
FROM "trial_grants" tg
ON CONFLICT ("workspace_id") DO NOTHING;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION aera_mirror_trial_subscription() RETURNS trigger AS $$
BEGIN
  INSERT INTO "subscriptions" (
    "id", "workspace_id", "plan_id", "status", "trial_start", "trial_end", "created_at", "updated_at"
  ) VALUES (
    'sub_trial_' || md5(NEW."workspace_id"),
    NEW."workspace_id",
    null,
    CASE WHEN NEW."expires_at" > now() THEN 'TRIALING'::"subscription_status" ELSE 'EXPIRED'::"subscription_status" END,
    NEW."granted_at",
    NEW."expires_at",
    NEW."granted_at",
    now()
  )
  ON CONFLICT ("workspace_id") DO UPDATE SET
    "trial_start" = coalesce("subscriptions"."trial_start", EXCLUDED."trial_start"),
    "trial_end" = coalesce("subscriptions"."trial_end", EXCLUDED."trial_end"),
    "status" = CASE
      WHEN "subscriptions"."status" = 'NONE' THEN EXCLUDED."status"
      ELSE "subscriptions"."status"
    END,
    "updated_at" = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER trial_grant_mirrors_subscription
  AFTER INSERT ON "trial_grants"
  FOR EACH ROW EXECUTE FUNCTION aera_mirror_trial_subscription();
--> statement-breakpoint

-- Provider identity and normalized payload are immutable. Processing status may move between
-- RECEIVED/FAILED/PROCESSED for crash-safe replay, and rows cannot be deleted.
CREATE OR REPLACE FUNCTION aera_payment_webhook_event_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment_webhook_events are append-only';
  END IF;
  IF OLD."provider" IS DISTINCT FROM NEW."provider"
    OR OLD."provider_event_id" IS DISTINCT FROM NEW."provider_event_id"
    OR OLD."payload_hash" IS DISTINCT FROM NEW."payload_hash"
    OR OLD."payload" IS DISTINCT FROM NEW."payload"
    OR OLD."event_type" IS DISTINCT FROM NEW."event_type"
    OR OLD."occurred_at" IS DISTINCT FROM NEW."occurred_at" THEN
    RAISE EXCEPTION 'payment_webhook_events identity/payload are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER payment_webhook_events_guard
  BEFORE UPDATE OR DELETE ON "payment_webhook_events"
  FOR EACH ROW EXECUTE FUNCTION aera_payment_webhook_event_guard();
