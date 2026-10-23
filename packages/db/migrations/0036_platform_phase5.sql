CREATE TABLE "automation_bots" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_automation_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"delivered" boolean NOT NULL,
	"summary" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"actor_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_steps" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"config" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"seo_title" text,
	"seo_description" text,
	"publish_state" text NOT NULL,
	"published_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "content_entries_state" CHECK ("content_entries"."publish_state" in ('draft', 'published')),
	CONSTRAINT "content_entries_kind" CHECK ("content_entries"."kind" in ('page', 'post'))
);
--> statement-breakpoint
CREATE TABLE "custom_object_associations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"from_record_id" text NOT NULL,
	"to_record_id" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "custom_object_definitions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"api_name" text NOT NULL,
	"label" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "custom_object_properties" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"definition_id" text NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"value_type" text NOT NULL,
	"required" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "custom_object_properties_type" CHECK ("custom_object_properties"."value_type" in ('string', 'number', 'boolean', 'time'))
);
--> statement-breakpoint
CREATE TABLE "custom_object_records" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"definition_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "custom_object_values" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"record_id" text NOT NULL,
	"property_id" text NOT NULL,
	"value_text" text,
	"value_number" text,
	"value_boolean" boolean,
	"value_time" timestamp with time zone,
	CONSTRAINT "custom_object_values_one_value" CHECK ((
        ("custom_object_values"."value_text" is not null)::int +
        ("custom_object_values"."value_number" is not null)::int +
        ("custom_object_values"."value_boolean" is not null)::int +
        ("custom_object_values"."value_time" is not null)::int
      ) = 1)
);
--> statement-breakpoint
CREATE TABLE "dataset_exports" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"dataset_id" text NOT NULL,
	"body" text NOT NULL,
	"freshness_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "enterprise_idp_configs" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"id" text NOT NULL,
	"issuer" text NOT NULL,
	"audience" text NOT NULL,
	"public_key_pem" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "enterprise_sso_assertions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"assertion_id" text NOT NULL,
	"subject" text NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "permission_set_grants" (
	"set_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"permission" text NOT NULL,
	CONSTRAINT "permission_set_grants_set_id_permission_pk" PRIMARY KEY("set_id","permission")
);
--> statement-breakpoint
CREATE TABLE "permission_set_members" (
	"set_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "permission_set_members_set_id_user_id_pk" PRIMARY KEY("set_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "permission_sets" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saved_datasets" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"source_kind" text NOT NULL,
	"metric_keys" jsonb,
	"definition_id" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "saved_datasets_one_source" CHECK ("saved_datasets"."source_kind" in ('metrics', 'custom_object'))
);
--> statement-breakpoint
CREATE TABLE "workspace_extensions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"extension_key" text NOT NULL,
	"status" text NOT NULL,
	"config" jsonb NOT NULL,
	"installed_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"installed_by" text NOT NULL,
	CONSTRAINT "workspace_extensions_status" CHECK ("workspace_extensions"."status" in ('installed', 'revoked'))
);
--> statement-breakpoint
ALTER TABLE "automation_bots" ADD CONSTRAINT "automation_bots_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_automation_outbox" ADD CONSTRAINT "platform_automation_outbox_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_automation_outbox" ADD CONSTRAINT "platform_automation_outbox_bot_id_automation_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."automation_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_steps" ADD CONSTRAINT "automation_steps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_steps" ADD CONSTRAINT "automation_steps_bot_id_automation_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."automation_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_entries" ADD CONSTRAINT "content_entries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_associations" ADD CONSTRAINT "custom_object_associations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_associations" ADD CONSTRAINT "custom_object_associations_from_record_id_custom_object_records_id_fk" FOREIGN KEY ("from_record_id") REFERENCES "public"."custom_object_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_associations" ADD CONSTRAINT "custom_object_associations_to_record_id_custom_object_records_id_fk" FOREIGN KEY ("to_record_id") REFERENCES "public"."custom_object_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_definitions" ADD CONSTRAINT "custom_object_definitions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_properties" ADD CONSTRAINT "custom_object_properties_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_properties" ADD CONSTRAINT "custom_object_properties_definition_id_custom_object_definitions_id_fk" FOREIGN KEY ("definition_id") REFERENCES "public"."custom_object_definitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_records" ADD CONSTRAINT "custom_object_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_records" ADD CONSTRAINT "custom_object_records_definition_id_custom_object_definitions_id_fk" FOREIGN KEY ("definition_id") REFERENCES "public"."custom_object_definitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_values" ADD CONSTRAINT "custom_object_values_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_values" ADD CONSTRAINT "custom_object_values_record_id_custom_object_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."custom_object_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_object_values" ADD CONSTRAINT "custom_object_values_property_id_custom_object_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."custom_object_properties"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataset_exports" ADD CONSTRAINT "dataset_exports_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataset_exports" ADD CONSTRAINT "dataset_exports_dataset_id_saved_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."saved_datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enterprise_idp_configs" ADD CONSTRAINT "enterprise_idp_configs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enterprise_sso_assertions" ADD CONSTRAINT "enterprise_sso_assertions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "permission_set_grants" ADD CONSTRAINT "permission_set_grants_set_id_permission_sets_id_fk" FOREIGN KEY ("set_id") REFERENCES "public"."permission_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "permission_set_grants" ADD CONSTRAINT "permission_set_grants_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "permission_set_members" ADD CONSTRAINT "permission_set_members_set_id_permission_sets_id_fk" FOREIGN KEY ("set_id") REFERENCES "public"."permission_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "permission_set_members" ADD CONSTRAINT "permission_set_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "permission_sets" ADD CONSTRAINT "permission_sets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_datasets" ADD CONSTRAINT "saved_datasets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_extensions" ADD CONSTRAINT "workspace_extensions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "automation_bots_workspace_idx" ON "automation_bots" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "platform_automation_outbox_workspace_idx" ON "platform_automation_outbox" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_steps_position_uq" ON "automation_steps" USING btree ("bot_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "content_entries_workspace_slug_uq" ON "content_entries" USING btree ("workspace_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "content_entries_published_slug_uq" ON "content_entries" USING btree ("slug") WHERE "content_entries"."publish_state" = 'published';--> statement-breakpoint
CREATE UNIQUE INDEX "custom_object_associations_uq" ON "custom_object_associations" USING btree ("workspace_id","from_record_id","to_record_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "custom_object_definitions_name_uq" ON "custom_object_definitions" USING btree ("workspace_id","api_name");--> statement-breakpoint
CREATE INDEX "custom_object_definitions_workspace_idx" ON "custom_object_definitions" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "custom_object_properties_key_uq" ON "custom_object_properties" USING btree ("definition_id","key");--> statement-breakpoint
CREATE INDEX "custom_object_properties_workspace_idx" ON "custom_object_properties" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "custom_object_records_definition_idx" ON "custom_object_records" USING btree ("workspace_id","definition_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "custom_object_values_property_uq" ON "custom_object_values" USING btree ("record_id","property_id");--> statement-breakpoint
CREATE INDEX "custom_object_values_workspace_idx" ON "custom_object_values" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "dataset_exports_workspace_idx" ON "dataset_exports" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "enterprise_sso_assertions_jti_uq" ON "enterprise_sso_assertions" USING btree ("workspace_id","assertion_id");--> statement-breakpoint
CREATE UNIQUE INDEX "permission_sets_name_uq" ON "permission_sets" USING btree ("workspace_id","name");--> statement-breakpoint
CREATE INDEX "saved_datasets_workspace_idx" ON "saved_datasets" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "workspace_extensions_workspace_idx" ON "workspace_extensions" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_extensions_installed_uq" ON "workspace_extensions" USING btree ("workspace_id","extension_key") WHERE "workspace_extensions"."status" = 'installed';