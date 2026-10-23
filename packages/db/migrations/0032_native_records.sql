CREATE TABLE "native_associations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"type" text NOT NULL,
	"from_object" text NOT NULL,
	"from_id" text NOT NULL,
	"to_object" text NOT NULL,
	"to_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_companies" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"domain" text,
	"owner_id" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	"merged_into_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_contacts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"version" integer NOT NULL,
	"display_name" text NOT NULL,
	"email" text,
	"phone" text,
	"owner_id" text,
	"company_id" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	"merged_into_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_deals" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"amount_minor" bigint,
	"currency" text,
	"owner_id" text,
	"pipeline_id" text NOT NULL,
	"stage_id" text NOT NULL,
	"company_id" text,
	"contact_id" text,
	"close_date" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	"merged_into_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "native_deals_amount_minor_nonnegative" CHECK ("native_deals"."amount_minor" is null or "native_deals"."amount_minor" >= 0)
);
--> statement-breakpoint
CREATE TABLE "native_idempotency" (
	"workspace_id" text NOT NULL,
	"key" text NOT NULL,
	"route" text NOT NULL,
	"body_hash" text NOT NULL,
	"status" integer NOT NULL,
	"body" jsonb,
	CONSTRAINT "native_idempotency_workspace_id_key_route_pk" PRIMARY KEY("workspace_id","key","route")
);
--> statement-breakpoint
CREATE TABLE "native_merges" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"object" text NOT NULL,
	"target_id" text NOT NULL,
	"source_id" text NOT NULL,
	"match" text NOT NULL,
	"actor_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_pipelines" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_property_definitions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"version" integer NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"type" text NOT NULL,
	"applies_to" text NOT NULL,
	"required" boolean DEFAULT false NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_property_values" (
	"workspace_id" text NOT NULL,
	"definition_id" text NOT NULL,
	"record_object" text NOT NULL,
	"record_id" text NOT NULL,
	"key" text NOT NULL,
	"type" text NOT NULL,
	"value_text" text,
	"value_number" text,
	"value_boolean" boolean,
	"amount_minor" bigint,
	"currency" text,
	CONSTRAINT "native_property_values_workspace_id_definition_id_record_id_pk" PRIMARY KEY("workspace_id","definition_id","record_id")
);
--> statement-breakpoint
CREATE TABLE "native_saved_views" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"version" integer NOT NULL,
	"object" text NOT NULL,
	"name" text NOT NULL,
	"owner_id" text NOT NULL,
	"visibility" text NOT NULL,
	"filters" jsonb NOT NULL,
	"sort" text NOT NULL,
	"layout" text NOT NULL,
	"columns" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_stages" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"pipeline_id" text NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "native_associations" ADD CONSTRAINT "native_associations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_companies" ADD CONSTRAINT "native_companies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_contacts" ADD CONSTRAINT "native_contacts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_deals" ADD CONSTRAINT "native_deals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_idempotency" ADD CONSTRAINT "native_idempotency_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_merges" ADD CONSTRAINT "native_merges_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_pipelines" ADD CONSTRAINT "native_pipelines_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_property_definitions" ADD CONSTRAINT "native_property_definitions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_property_values" ADD CONSTRAINT "native_property_values_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_saved_views" ADD CONSTRAINT "native_saved_views_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_stages" ADD CONSTRAINT "native_stages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "native_associations_workspace_idx" ON "native_associations" USING btree ("workspace_id","from_id","to_id");--> statement-breakpoint
CREATE INDEX "native_companies_workspace_updated_idx" ON "native_companies" USING btree ("workspace_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "native_contacts_workspace_updated_idx" ON "native_contacts" USING btree ("workspace_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "native_deals_workspace_updated_idx" ON "native_deals" USING btree ("workspace_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "native_merges_workspace_idx" ON "native_merges" USING btree ("workspace_id","target_id");--> statement-breakpoint
CREATE INDEX "native_pipelines_workspace_idx" ON "native_pipelines" USING btree ("workspace_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "native_property_definitions_key_idx" ON "native_property_definitions" USING btree ("workspace_id","applies_to","key") WHERE "native_property_definitions"."archived" = false;--> statement-breakpoint
CREATE INDEX "native_saved_views_workspace_idx" ON "native_saved_views" USING btree ("workspace_id","object","owner_id");--> statement-breakpoint
CREATE INDEX "native_stages_workspace_pipeline_idx" ON "native_stages" USING btree ("workspace_id","pipeline_id","position");