CREATE TABLE "commerce_buyer_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"customer_ref_type" text NOT NULL,
	"customer_ref_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "commerce_catalog_fields" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"field_key" text NOT NULL,
	"label" text NOT NULL,
	"value_type" text NOT NULL,
	"required" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "commerce_idempotency" (
	"workspace_id" text NOT NULL,
	"scope" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"status_code" integer NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "commerce_idempotency_workspace_id_scope_idempotency_key_pk" PRIMARY KEY("workspace_id","scope","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "commerce_invoices" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"quote_id" text,
	"status" text NOT NULL,
	"customer_ref_type" text,
	"customer_ref_id" text,
	"customer_name" text,
	"customer_email" text,
	"currency" text NOT NULL,
	"amount_minor" integer,
	"issued_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "commerce_line_items" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"product_id" text,
	"description" text NOT NULL,
	"quantity" integer NOT NULL,
	"unit_amount_minor" integer NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "commerce_line_items_quantity_pos" CHECK ("commerce_line_items"."quantity" >= 1),
	CONSTRAINT "commerce_line_items_amount_nonneg" CHECK ("commerce_line_items"."amount_minor" >= 0)
);
--> statement-breakpoint
CREATE TABLE "commerce_payment_links" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"invoice_id" text NOT NULL,
	"status" text NOT NULL,
	"provider_configured" boolean NOT NULL,
	"amount_minor" integer,
	"currency" text NOT NULL,
	"payment_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "commerce_payment_links_provider_off" CHECK ("commerce_payment_links"."provider_configured" = false)
);
--> statement-breakpoint
CREATE TABLE "commerce_payments" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"invoice_id" text,
	"state" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"origin" text NOT NULL,
	"manual" boolean NOT NULL,
	"provider_event_id" text,
	"revenue_type" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "commerce_payments_amount_pos" CHECK ("commerce_payments"."amount_minor" >= 1)
);
--> statement-breakpoint
CREATE TABLE "commerce_products" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"sku" text,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"active" boolean NOT NULL,
	"custom_fields" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "commerce_products_amount_nonneg" CHECK ("commerce_products"."amount_minor" >= 0)
);
--> statement-breakpoint
CREATE TABLE "commerce_provider_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"payment_id" text NOT NULL,
	"external_event_id" text NOT NULL,
	"outcome" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "commerce_quotes" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"status" text NOT NULL,
	"customer_ref_type" text,
	"customer_ref_id" text,
	"deal_ref_type" text,
	"deal_ref_id" text,
	"customer_name" text,
	"customer_email" text,
	"currency" text NOT NULL,
	"expected_amount_minor" integer,
	"decision_note" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"acceptance_actor" text,
	"acceptance_at" timestamp with time zone,
	"acceptance_document_hash" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "commerce_quotes_expected_nonneg" CHECK ("commerce_quotes"."expected_amount_minor" is null or "commerce_quotes"."expected_amount_minor" >= 0)
);
--> statement-breakpoint
CREATE TABLE "commerce_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"subject" text NOT NULL,
	"customer_ref_type" text,
	"customer_ref_id" text,
	"customer_name" text,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"interval" text NOT NULL,
	"status" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "commerce_subscriptions_subject_customer" CHECK ("commerce_subscriptions"."subject" = 'customer')
);
--> statement-breakpoint
ALTER TABLE "commerce_buyer_tokens" ADD CONSTRAINT "commerce_buyer_tokens_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "commerce_catalog_fields" ADD CONSTRAINT "commerce_catalog_fields_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "commerce_idempotency" ADD CONSTRAINT "commerce_idempotency_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "commerce_invoices" ADD CONSTRAINT "commerce_invoices_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "commerce_line_items" ADD CONSTRAINT "commerce_line_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "commerce_payment_links" ADD CONSTRAINT "commerce_payment_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "commerce_payments" ADD CONSTRAINT "commerce_payments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "commerce_products" ADD CONSTRAINT "commerce_products_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "commerce_provider_events" ADD CONSTRAINT "commerce_provider_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "commerce_quotes" ADD CONSTRAINT "commerce_quotes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "commerce_subscriptions" ADD CONSTRAINT "commerce_subscriptions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "commerce_buyer_tokens_hash_uq" ON "commerce_buyer_tokens" USING btree ("token_hash");
--> statement-breakpoint
CREATE UNIQUE INDEX "commerce_catalog_fields_key_uq" ON "commerce_catalog_fields" USING btree ("workspace_id","field_key");
--> statement-breakpoint
CREATE INDEX "commerce_invoices_workspace_idx" ON "commerce_invoices" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX "commerce_line_items_owner_idx" ON "commerce_line_items" USING btree ("workspace_id","owner_type","owner_id");
--> statement-breakpoint
CREATE INDEX "commerce_payment_links_workspace_idx" ON "commerce_payment_links" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX "commerce_payments_workspace_idx" ON "commerce_payments" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX "commerce_products_workspace_idx" ON "commerce_products" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "commerce_provider_events_uq" ON "commerce_provider_events" USING btree ("workspace_id","external_event_id");
--> statement-breakpoint
CREATE INDEX "commerce_quotes_workspace_idx" ON "commerce_quotes" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX "commerce_subscriptions_workspace_idx" ON "commerce_subscriptions" USING btree ("workspace_id","created_at");
