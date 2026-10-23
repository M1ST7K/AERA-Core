-- Commerce: the user's own products, quotes, invoices, payments and customer subscriptions.
-- Separate from AERA subscription billing (billing_*). Documents are JSON; the columns beside
-- them are the searchable index both stores filter and sort on.
CREATE TABLE IF NOT EXISTS "commerce_objects" (
  "workspace_id" text NOT NULL,
  "object_type" text NOT NULL,
  "id" text NOT NULL,
  "status" text NOT NULL,
  "currency" text,
  "number" integer,
  "search" text NOT NULL,
  "doc_date" text NOT NULL,
  "due_date" text,
  "total_minor" bigint,
  "deal_id" text,
  "company_id" text,
  "contact_id" text,
  "parent_id" text,
  "version" integer NOT NULL,
  "created_at" text NOT NULL,
  "updated_at" text NOT NULL,
  "data" jsonb NOT NULL,
  CONSTRAINT "commerce_objects_workspace_id_object_type_id_pk" PRIMARY KEY("workspace_id","object_type","id"),
  CONSTRAINT "commerce_objects_type_check" CHECK ("object_type" IN ('product', 'quote', 'invoice', 'payment', 'subscription'))
);
--> statement-breakpoint
ALTER TABLE "commerce_objects" ADD CONSTRAINT "commerce_objects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "commerce_objects_status_idx" ON "commerce_objects" USING btree ("workspace_id","object_type","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "commerce_objects_parent_idx" ON "commerce_objects" USING btree ("workspace_id","parent_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "commerce_objects_deal_idx" ON "commerce_objects" USING btree ("workspace_id","deal_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "commerce_counters" (
  "workspace_id" text NOT NULL,
  "kind" text NOT NULL,
  "value" integer NOT NULL,
  CONSTRAINT "commerce_counters_workspace_id_kind_pk" PRIMARY KEY("workspace_id","kind")
);
--> statement-breakpoint
ALTER TABLE "commerce_counters" ADD CONSTRAINT "commerce_counters_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "commerce_idempotency" (
  "workspace_id" text NOT NULL,
  "actor_id" text NOT NULL,
  "key" text NOT NULL,
  "request_hash" text NOT NULL,
  "status" integer NOT NULL,
  "body" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "commerce_idempotency_workspace_id_actor_id_key_pk" PRIMARY KEY("workspace_id","actor_id","key")
);
--> statement-breakpoint
ALTER TABLE "commerce_idempotency" ADD CONSTRAINT "commerce_idempotency_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- TEMPORARY until the CRM foundation (0031) is on main: the shared append-only audit log that
-- commerce writes to. Removed from this file when this branch is rebased onto 0031.
CREATE TABLE IF NOT EXISTS "crm_audit_events" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "at" timestamp with time zone NOT NULL,
  "actor_id" text,
  "origin" text NOT NULL,
  "correlation_id" text,
  "action" text NOT NULL,
  "object_type" text NOT NULL,
  "object_id" text NOT NULL,
  "before" jsonb,
  "after" jsonb
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_audit_events_object_idx" ON "crm_audit_events" USING btree ("workspace_id","object_type","object_id");
