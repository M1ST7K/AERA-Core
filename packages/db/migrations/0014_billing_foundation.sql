CREATE TYPE "public"."billing_period" AS ENUM('MONTH');
--> statement-breakpoint
CREATE TYPE "public"."subscription_status" AS ENUM(
  'NONE',
  'TRIALING',
  'ACTIVE',
  'PAST_DUE',
  'GRACE_PERIOD',
  'CANCELED',
  'EXPIRED'
);
--> statement-breakpoint
CREATE TYPE "public"."subscription_item_type" AS ENUM('BASE_PLAN', 'CRM_SLOT');
--> statement-breakpoint
CREATE TYPE "public"."integration_slot_status" AS ENUM('AVAILABLE', 'OCCUPIED', 'SUSPENDED');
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
CREATE UNIQUE INDEX "plans_code_unique" ON "plans" USING btree ("code");
--> statement-breakpoint

CREATE TABLE "plan_prices" (
  "id" text PRIMARY KEY NOT NULL,
  "plan_id" text NOT NULL,
  "currency" text NOT NULL,
  "amount_minor" integer NOT NULL,
  "billing_period" "billing_period" NOT NULL,
  "active_from" timestamp with time zone NOT NULL,
  "active_until" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "plan_prices_amount_positive" CHECK ("plan_prices"."amount_minor" > 0),
  CONSTRAINT "plan_prices_interval_valid"
    CHECK ("plan_prices"."active_until" is null or "plan_prices"."active_until" > "plan_prices"."active_from")
);
--> statement-breakpoint
ALTER TABLE "plan_prices"
ADD CONSTRAINT "plan_prices_plan_id_plans_id_fk"
FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "plan_prices_lookup_idx"
ON "plan_prices" USING btree ("plan_id", "currency", "billing_period", "active_from");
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
  "provider_customer_id" text,
  "provider_subscription_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "subscriptions"
ADD CONSTRAINT "subscriptions_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscriptions"
ADD CONSTRAINT "subscriptions_plan_id_plans_id_fk"
FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "subscriptions_workspace_unique" ON "subscriptions" USING btree ("workspace_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "subscriptions_provider_subscription_unique"
ON "subscriptions" USING btree ("provider_subscription_id");
--> statement-breakpoint
CREATE INDEX "subscriptions_status_idx" ON "subscriptions" USING btree ("status");
--> statement-breakpoint

CREATE TABLE "subscription_items" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "subscription_id" text NOT NULL,
  "type" "subscription_item_type" NOT NULL,
  "plan_price_id" text,
  "quantity" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "subscription_items_quantity_positive" CHECK ("subscription_items"."quantity" > 0),
  CONSTRAINT "subscription_items_shape_valid" CHECK (
    ("subscription_items"."type" = 'BASE_PLAN' and "subscription_items"."plan_price_id" is not null and "subscription_items"."quantity" = 1)
    or ("subscription_items"."type" = 'CRM_SLOT' and "subscription_items"."plan_price_id" is null and "subscription_items"."quantity" <= 10)
  )
);
--> statement-breakpoint
ALTER TABLE "subscription_items"
ADD CONSTRAINT "subscription_items_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_items"
ADD CONSTRAINT "subscription_items_subscription_id_subscriptions_id_fk"
FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id")
ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_items"
ADD CONSTRAINT "subscription_items_plan_price_id_plan_prices_id_fk"
FOREIGN KEY ("plan_price_id") REFERENCES "public"."plan_prices"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "subscription_items_workspace_idx" ON "subscription_items" USING btree ("workspace_id");
--> statement-breakpoint
CREATE INDEX "subscription_items_subscription_idx" ON "subscription_items" USING btree ("subscription_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_items_subscription_type_unique"
ON "subscription_items" USING btree ("subscription_id", "type");
--> statement-breakpoint

CREATE TABLE "integration_slots" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "subscription_item_id" text,
  "status" "integration_slot_status" DEFAULT 'AVAILABLE' NOT NULL,
  "assigned_integration_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "integration_slots_assignment_valid" CHECK (
    ("integration_slots"."status" = 'OCCUPIED' and "integration_slots"."assigned_integration_id" is not null)
    or ("integration_slots"."status" <> 'OCCUPIED' and "integration_slots"."assigned_integration_id" is null)
  )
);
--> statement-breakpoint
ALTER TABLE "integration_slots"
ADD CONSTRAINT "integration_slots_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "integration_slots"
ADD CONSTRAINT "integration_slots_subscription_item_id_subscription_items_id_fk"
FOREIGN KEY ("subscription_item_id") REFERENCES "public"."subscription_items"("id")
ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "integration_slots"
ADD CONSTRAINT "integration_slots_assigned_integration_id_connections_id_fk"
FOREIGN KEY ("assigned_integration_id") REFERENCES "public"."connections"("id")
ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "integration_slots_workspace_idx"
ON "integration_slots" USING btree ("workspace_id", "status");
--> statement-breakpoint
CREATE UNIQUE INDEX "integration_slots_assigned_integration_unique"
ON "integration_slots" USING btree ("assigned_integration_id");
--> statement-breakpoint

INSERT INTO "plans" ("id", "code", "name", "active")
VALUES
  ('plan_start', 'START', 'Start', true),
  ('plan_business', 'BUSINESS', 'Business', true),
  ('plan_pro', 'PRO', 'Pro', true);
--> statement-breakpoint
INSERT INTO "plan_prices" (
  "id",
  "plan_id",
  "currency",
  "amount_minor",
  "billing_period",
  "active_from"
)
VALUES
  ('price_start_rub_month_20260929', 'plan_start', 'RUB', 299000, 'MONTH', '2026-09-29T00:00:00.000Z'),
  ('price_business_rub_month_20260929', 'plan_business', 'RUB', 699000, 'MONTH', '2026-09-29T00:00:00.000Z'),
  ('price_pro_rub_month_20260929', 'plan_pro', 'RUB', 1499000, 'MONTH', '2026-09-29T00:00:00.000Z');
