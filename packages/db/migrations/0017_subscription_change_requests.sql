CREATE TYPE "public"."subscription_change_mode" AS ENUM('IMMEDIATE', 'NEXT_PERIOD');
--> statement-breakpoint
CREATE TYPE "public"."subscription_change_status" AS ENUM('REQUESTED', 'PROVIDER_ACCEPTED', 'APPLIED', 'FAILED', 'CANCELED');
--> statement-breakpoint
CREATE TABLE "subscription_change_requests" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "subscription_id" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "request_fingerprint" text NOT NULL,
  "mode" "subscription_change_mode" NOT NULL,
  "status" "subscription_change_status" NOT NULL,
  "from_plan_price_id" text NOT NULL,
  "from_addon_price_id" text,
  "from_total_crm_slots" integer NOT NULL,
  "target_plan_id" text NOT NULL,
  "target_plan_price_id" text NOT NULL,
  "target_addon_price_id" text,
  "target_extra_crm_slots" integer NOT NULL,
  "target_total_crm_slots" integer NOT NULL,
  "keep_integration_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "provider" text NOT NULL,
  "provider_change_id" text,
  "effective_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "applied_at" timestamp with time zone,
  CONSTRAINT "subscription_change_requests_extra_crm_valid" CHECK ("subscription_change_requests"."target_extra_crm_slots" in (0, 1, 3, 5, 9)),
  CONSTRAINT "subscription_change_requests_total_crm_valid" CHECK ("subscription_change_requests"."target_total_crm_slots" = 1 + "subscription_change_requests"."target_extra_crm_slots" and "subscription_change_requests"."target_total_crm_slots" >= 1 and "subscription_change_requests"."target_total_crm_slots" <= 10),
  CONSTRAINT "subscription_change_requests_from_total_valid" CHECK ("subscription_change_requests"."from_total_crm_slots" in (1, 2, 4, 6, 10)),
  CONSTRAINT "subscription_change_requests_from_addon_shape" CHECK (
    ("subscription_change_requests"."from_total_crm_slots" = 1 and "subscription_change_requests"."from_addon_price_id" is null)
    or ("subscription_change_requests"."from_total_crm_slots" in (2, 4, 6, 10) and "subscription_change_requests"."from_addon_price_id" is not null)
  ),
  CONSTRAINT "subscription_change_requests_target_addon_shape" CHECK (
    ("subscription_change_requests"."target_extra_crm_slots" = 0 and "subscription_change_requests"."target_addon_price_id" is null)
    or ("subscription_change_requests"."target_extra_crm_slots" in (1, 3, 5, 9) and "subscription_change_requests"."target_addon_price_id" is not null)
  ),
  CONSTRAINT "subscription_change_requests_keep_shape" CHECK (
    jsonb_typeof("subscription_change_requests"."keep_integration_ids") = 'array'
    and jsonb_array_length("subscription_change_requests"."keep_integration_ids") <= "subscription_change_requests"."target_total_crm_slots"
  )
);
--> statement-breakpoint
ALTER TABLE "subscription_change_requests" ADD CONSTRAINT "subscription_change_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_change_requests" ADD CONSTRAINT "subscription_change_requests_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_change_requests" ADD CONSTRAINT "subscription_change_requests_from_plan_price_id_plan_prices_id_fk" FOREIGN KEY ("from_plan_price_id") REFERENCES "public"."plan_prices"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_change_requests" ADD CONSTRAINT "subscription_change_requests_from_addon_price_id_crm_addon_prices_id_fk" FOREIGN KEY ("from_addon_price_id") REFERENCES "public"."crm_addon_prices"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_change_requests" ADD CONSTRAINT "subscription_change_requests_target_plan_id_plans_id_fk" FOREIGN KEY ("target_plan_id") REFERENCES "public"."plans"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_change_requests" ADD CONSTRAINT "subscription_change_requests_target_plan_price_id_plan_prices_id_fk" FOREIGN KEY ("target_plan_price_id") REFERENCES "public"."plan_prices"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "subscription_change_requests" ADD CONSTRAINT "subscription_change_requests_target_addon_price_id_crm_addon_prices_id_fk" FOREIGN KEY ("target_addon_price_id") REFERENCES "public"."crm_addon_prices"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_change_requests_workspace_idempotency_unique" ON "subscription_change_requests" USING btree ("workspace_id", "idempotency_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_change_requests_provider_change_unique" ON "subscription_change_requests" USING btree ("provider", "provider_change_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_change_requests_workspace_open_unique"
ON "subscription_change_requests" USING btree ("workspace_id")
WHERE "status" in ('REQUESTED', 'PROVIDER_ACCEPTED');
--> statement-breakpoint
CREATE INDEX "subscription_change_requests_workspace_created_idx" ON "subscription_change_requests" USING btree ("workspace_id", "created_at");
