-- Native CRM records (Major 3): companies, contacts, deals, pipelines and stages, typed custom
-- property definitions, associations, tags, the append-only CRM audit trail and create
-- idempotency keys. Every row carries workspace_id; records are soft-deleted and restorable.
CREATE TABLE IF NOT EXISTS "crm_companies" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "owner_user_id" text,
  "sort_name" text NOT NULL,
  "properties" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "created_by" text,
  "updated_by" text,
  "deleted_at" timestamp with time zone,
  "name" text NOT NULL,
  "domain" text,
  "industry" text,
  "phone" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_companies_ws_updated_idx" ON "crm_companies" USING btree ("workspace_id", "updated_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_companies_ws_name_idx" ON "crm_companies" USING btree ("workspace_id", "sort_name", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_companies_ws_domain_idx" ON "crm_companies" USING btree ("workspace_id", "domain");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_contacts" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "owner_user_id" text,
  "sort_name" text NOT NULL,
  "properties" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "created_by" text,
  "updated_by" text,
  "deleted_at" timestamp with time zone,
  "first_name" text,
  "last_name" text,
  "email" text,
  "phone" text,
  "job_title" text,
  "primary_company_id" text REFERENCES "crm_companies"("id") ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_contacts_ws_updated_idx" ON "crm_contacts" USING btree ("workspace_id", "updated_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_contacts_ws_name_idx" ON "crm_contacts" USING btree ("workspace_id", "sort_name", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_contacts_ws_email_idx" ON "crm_contacts" USING btree ("workspace_id", "email");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_contacts_ws_company_idx" ON "crm_contacts" USING btree ("workspace_id", "primary_company_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_pipelines" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "name" text NOT NULL,
  "position" integer NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "archived_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_pipelines_ws_idx" ON "crm_pipelines" USING btree ("workspace_id", "position");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "crm_pipelines_one_default_uq" ON "crm_pipelines" USING btree ("workspace_id") WHERE "crm_pipelines"."is_default";
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_pipeline_stages" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "pipeline_id" text NOT NULL REFERENCES "crm_pipelines"("id") ON DELETE cascade,
  "name" text NOT NULL,
  "position" integer NOT NULL,
  "kind" text NOT NULL,
  "probability" integer,
  "forecast_category" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "crm_stages_kind_check" CHECK ("crm_pipeline_stages"."kind" in ('open', 'won', 'lost')),
  CONSTRAINT "crm_stages_forecast_check" CHECK ("crm_pipeline_stages"."forecast_category" in ('pipeline', 'best_case', 'commit', 'closed_won', 'closed_lost')),
  CONSTRAINT "crm_stages_probability_check" CHECK ("crm_pipeline_stages"."probability" is null or ("crm_pipeline_stages"."probability" >= 0 and "crm_pipeline_stages"."probability" <= 100))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_stages_pipeline_idx" ON "crm_pipeline_stages" USING btree ("workspace_id", "pipeline_id", "position");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_deals" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "owner_user_id" text,
  "sort_name" text NOT NULL,
  "properties" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "created_by" text,
  "updated_by" text,
  "deleted_at" timestamp with time zone,
  "name" text NOT NULL,
  "pipeline_id" text NOT NULL REFERENCES "crm_pipelines"("id"),
  "stage_id" text NOT NULL REFERENCES "crm_pipeline_stages"("id"),
  "amount_minor" bigint,
  "currency" text NOT NULL,
  "amount_source" text DEFAULT 'manual' NOT NULL,
  "expected_close_date" text,
  "stage_changed_at" timestamp with time zone NOT NULL,
  "closed_at" timestamp with time zone,
  CONSTRAINT "crm_deals_currency_check" CHECK ("crm_deals"."currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "crm_deals_amount_source_check" CHECK ("crm_deals"."amount_source" in ('manual', 'line_items'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_deals_ws_updated_idx" ON "crm_deals" USING btree ("workspace_id", "updated_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_deals_ws_name_idx" ON "crm_deals" USING btree ("workspace_id", "sort_name", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_deals_ws_stage_idx" ON "crm_deals" USING btree ("workspace_id", "pipeline_id", "stage_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_property_definitions" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "object_type" text NOT NULL,
  "key" text NOT NULL,
  "label" text NOT NULL,
  "type" text NOT NULL,
  "options" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "required" boolean DEFAULT false NOT NULL,
  "position" integer NOT NULL,
  "archived_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "crm_property_key_uq" ON "crm_property_definitions" USING btree ("workspace_id", "object_type", "key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_associations" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "from_type" text NOT NULL,
  "from_id" text NOT NULL,
  "to_type" text NOT NULL,
  "to_id" text NOT NULL,
  "label" text,
  "created_at" timestamp with time zone NOT NULL,
  "created_by" text,
  "deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "crm_associations_pair_uq" ON "crm_associations" USING btree ("workspace_id", "from_type", "from_id", "to_type", "to_id") WHERE "crm_associations"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_associations_to_idx" ON "crm_associations" USING btree ("workspace_id", "to_type", "to_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_tags" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "name" text NOT NULL,
  "name_key" text NOT NULL,
  "color" text,
  "created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "crm_tags_name_uq" ON "crm_tags" USING btree ("workspace_id", "name_key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_record_tags" (
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "object_type" text NOT NULL,
  "object_id" text NOT NULL,
  "tag_id" text NOT NULL REFERENCES "crm_tags"("id") ON DELETE cascade,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "crm_record_tags_pk" PRIMARY KEY ("workspace_id", "object_type", "object_id", "tag_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_record_tags_tag_idx" ON "crm_record_tags" USING btree ("workspace_id", "tag_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_audit_events" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "at" timestamp with time zone NOT NULL,
  "actor_id" text,
  "origin" text NOT NULL,
  "correlation_id" text,
  "action" text NOT NULL,
  "object_type" text NOT NULL,
  "object_id" text NOT NULL,
  "before" jsonb,
  "after" jsonb,
  CONSTRAINT "crm_audit_origin_check" CHECK ("crm_audit_events"."origin" in ('user', 'workflow', 'integration', 'system', 'ai'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_audit_object_idx" ON "crm_audit_events" USING btree ("workspace_id", "object_type", "object_id", "at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_audit_ws_time_idx" ON "crm_audit_events" USING btree ("workspace_id", "at", "id");
--> statement-breakpoint
CREATE TRIGGER crm_audit_events_append_only
  BEFORE UPDATE OR DELETE ON "crm_audit_events"
  FOR EACH ROW EXECUTE FUNCTION aera_append_only();
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_idempotency_keys" (
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "scope" text NOT NULL,
  "key" text NOT NULL,
  "response_object_id" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "crm_idempotency_keys_pk" PRIMARY KEY ("workspace_id", "scope", "key")
);
