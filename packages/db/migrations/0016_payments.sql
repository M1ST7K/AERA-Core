CREATE TYPE "public"."checkout_attempt_status" AS ENUM(
  'CREATED',
  'REDIRECTED',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'EXPIRED'
);
--> statement-breakpoint
CREATE TYPE "public"."payment_webhook_status" AS ENUM(
  'RECEIVED',
  'PROCESSING',
  'PROCESSED',
  'FAILED'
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
CREATE TYPE "public"."billing_invoice_status" AS ENUM('OPEN', 'PAID', 'VOID', 'UNCOLLECTIBLE');
--> statement-breakpoint
CREATE TYPE "public"."payment_attempt_status" AS ENUM(
  'PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED'
);
--> statement-breakpoint

CREATE TABLE "checkout_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "actor_user_id" text NOT NULL,
  "plan_id" text NOT NULL,
  "plan_code" text NOT NULL,
  "plan_price_id" text NOT NULL,
  "amount_minor" integer NOT NULL,
  "currency" text NOT NULL,
  "status" "checkout_attempt_status" NOT NULL,
  "provider_session_id" text,
  "redirect_url" text,
  "created_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "failure_code" text,
  CONSTRAINT "checkout_attempts_amount_positive" CHECK ("checkout_attempts"."amount_minor" > 0)
);
--> statement-breakpoint
ALTER TABLE "checkout_attempts"
ADD CONSTRAINT "checkout_attempts_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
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
CREATE INDEX "checkout_attempts_workspace_idx"
ON "checkout_attempts" USING btree ("workspace_id", "created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_attempts_provider_session_unique"
ON "checkout_attempts" USING btree ("provider_session_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_attempts_one_open_idx"
ON "checkout_attempts" USING btree ("workspace_id")
WHERE "status" in ('CREATED', 'REDIRECTED');
--> statement-breakpoint

CREATE TABLE "payment_webhook_events" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "provider" text NOT NULL,
  "provider_event_id" text NOT NULL,
  "type" text NOT NULL,
  "payload" jsonb NOT NULL,
  "received_at" timestamp with time zone NOT NULL,
  "processing_started_at" timestamp with time zone,
  "processed_at" timestamp with time zone,
  "status" "payment_webhook_status" NOT NULL,
  "error" text,
  "attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payment_webhook_events"
ADD CONSTRAINT "payment_webhook_events_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "payment_webhook_events_provider_event_unique"
ON "payment_webhook_events" USING btree ("provider_event_id");
--> statement-breakpoint
CREATE INDEX "payment_webhook_events_workspace_idx"
ON "payment_webhook_events" USING btree ("workspace_id", "received_at");
--> statement-breakpoint

CREATE TABLE "payments" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "subscription_id" text NOT NULL,
  "checkout_attempt_id" text,
  "provider_payment_id" text NOT NULL,
  "amount_minor" integer NOT NULL,
  "refunded_minor" integer DEFAULT 0 NOT NULL,
  "currency" text NOT NULL,
  "status" "payment_status" NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "paid_at" timestamp with time zone,
  "failed_at" timestamp with time zone,
  CONSTRAINT "payments_amount_positive" CHECK ("payments"."amount_minor" > 0),
  CONSTRAINT "payments_refund_range"
    CHECK ("payments"."refunded_minor" >= 0 and "payments"."refunded_minor" <= "payments"."amount_minor")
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
ON "payments" USING btree ("provider_payment_id");
--> statement-breakpoint
CREATE INDEX "payments_workspace_idx" ON "payments" USING btree ("workspace_id", "created_at");
--> statement-breakpoint

CREATE TABLE "payment_refunds" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "payment_id" text NOT NULL,
  "provider_event_id" text NOT NULL,
  "amount_minor" integer NOT NULL,
  "occurred_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "payment_refunds_amount_positive" CHECK ("payment_refunds"."amount_minor" > 0)
);
--> statement-breakpoint
ALTER TABLE "payment_refunds"
ADD CONSTRAINT "payment_refunds_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "payment_refunds"
ADD CONSTRAINT "payment_refunds_payment_id_payments_id_fk"
FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "payment_refunds_provider_event_unique"
ON "payment_refunds" USING btree ("provider_event_id");
--> statement-breakpoint
CREATE INDEX "payment_refunds_payment_idx"
ON "payment_refunds" USING btree ("workspace_id", "payment_id", "occurred_at");
--> statement-breakpoint

CREATE TABLE "billing_invoices" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "subscription_id" text NOT NULL,
  "provider_invoice_id" text NOT NULL,
  "amount_minor" integer NOT NULL,
  "currency" text NOT NULL,
  "status" "billing_invoice_status" NOT NULL,
  "period_start" timestamp with time zone,
  "period_end" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL,
  "paid_at" timestamp with time zone,
  CONSTRAINT "billing_invoices_amount_positive" CHECK ("billing_invoices"."amount_minor" > 0)
);
--> statement-breakpoint
ALTER TABLE "billing_invoices"
ADD CONSTRAINT "billing_invoices_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "billing_invoices"
ADD CONSTRAINT "billing_invoices_subscription_id_subscriptions_id_fk"
FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_invoices_provider_invoice_unique"
ON "billing_invoices" USING btree ("provider_invoice_id");
--> statement-breakpoint
CREATE INDEX "billing_invoices_workspace_idx"
ON "billing_invoices" USING btree ("workspace_id", "created_at");
--> statement-breakpoint

CREATE TABLE "payment_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "invoice_id" text NOT NULL,
  "provider_attempt_id" text NOT NULL,
  "status" "payment_attempt_status" NOT NULL,
  "started_at" timestamp with time zone NOT NULL,
  "finished_at" timestamp with time zone,
  "failure_code" text
);
--> statement-breakpoint
ALTER TABLE "payment_attempts"
ADD CONSTRAINT "payment_attempts_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "payment_attempts"
ADD CONSTRAINT "payment_attempts_invoice_id_billing_invoices_id_fk"
FOREIGN KEY ("invoice_id") REFERENCES "public"."billing_invoices"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_provider_attempt_unique"
ON "payment_attempts" USING btree ("provider_attempt_id");
--> statement-breakpoint
CREATE INDEX "payment_attempts_workspace_idx"
ON "payment_attempts" USING btree ("workspace_id", "started_at");
