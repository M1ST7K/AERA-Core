CREATE TYPE "public"."connection_kind" AS ENUM('business', 'auxiliary');--> statement-breakpoint
CREATE TYPE "public"."connection_status" AS ENUM('healthy', 'degraded', 'action_required', 'syncing', 'rate_limited', 'disconnected');--> statement-breakpoint
CREATE TYPE "public"."dq_severity" AS ENUM('critical', 'high', 'medium', 'low', 'info');--> statement-breakpoint
CREATE TYPE "public"."processing_status" AS ENUM('pending', 'processed', 'failed', 'dead_lettered', 'duplicate');--> statement-breakpoint
CREATE TYPE "public"."sync_job_state" AS ENUM('queued', 'running', 'partial', 'succeeded', 'failed', 'rate_limited', 'auth_required', 'mapping_required', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."workspace_role" AS ENUM('owner', 'admin', 'viewer');--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"details" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "authority_policies" (
	"workspace_id" text NOT NULL,
	"version" integer NOT NULL,
	"order_by_concept" jsonb NOT NULL,
	"confirmed" boolean NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "authority_policies_workspace_id_version_pk" PRIMARY KEY("workspace_id","version")
);
--> statement-breakpoint
CREATE TABLE "canonical_records" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"canonical_type" text NOT NULL,
	"provider_entity_type" text NOT NULL,
	"provider_entity_id" text NOT NULL,
	"state" text,
	"native_status" text,
	"mapping_version" integer,
	"expected_value_minor" bigint,
	"expected_value_currency" text,
	"amount_minor" bigint,
	"amount_currency" text,
	"payment_direction" text,
	"payment_confirmed" boolean,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"relations" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"cross_references" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"present_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	"provider" text NOT NULL,
	"connector_version" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "connections" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" "connection_kind" NOT NULL,
	"position" integer NOT NULL,
	"provider_key" text NOT NULL,
	"provider_version" text NOT NULL,
	"display_name" text NOT NULL,
	"account_descriptor" text NOT NULL,
	"category" text NOT NULL,
	"capabilities" jsonb NOT NULL,
	"status" "connection_status" NOT NULL,
	"last_api_success_at" timestamp with time zone,
	"last_webhook_at" timestamp with time zone,
	"last_incremental_sync_at" timestamp with time zone,
	"last_reconciliation_at" timestamp with time zone,
	"token_expires_at" timestamp with time zone,
	"error_count" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "connector_credentials" (
	"connection_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"provider_key" text NOT NULL,
	"key_version" integer NOT NULL,
	"iv" text NOT NULL,
	"auth_tag" text NOT NULL,
	"ciphertext" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cross_connection_link_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"from_connection_id" text NOT NULL,
	"field" text NOT NULL,
	"to_connection_id" text NOT NULL,
	"to_provider_entity_type" text NOT NULL,
	"method" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "data_quality_issues" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"issue_key" text NOT NULL,
	"section" text NOT NULL,
	"code" text NOT NULL,
	"severity" "dq_severity" NOT NULL,
	"connection_id" text,
	"affected_metrics" jsonb NOT NULL,
	"message_key" text NOT NULL,
	"message_params" jsonb NOT NULL,
	"recommended_action_key" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"occurrences" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mapping_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"version" integer NOT NULL,
	"status_maps" jsonb NOT NULL,
	"required_fields" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "metric_facts" (
	"workspace_id" text NOT NULL,
	"metric_key" text NOT NULL,
	"dimensions_key" text NOT NULL,
	"dimensions" jsonb NOT NULL,
	"date_bucket" text NOT NULL,
	"value" bigint,
	"trust" text NOT NULL,
	"provenance" jsonb NOT NULL,
	"calculation_version" integer NOT NULL,
	"calculated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "metric_facts_workspace_id_metric_key_dimensions_key_date_bucket_pk" PRIMARY KEY("workspace_id","metric_key","dimensions_key","date_bucket")
);
--> statement-breakpoint
CREATE TABLE "raw_ingestion_envelopes" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"provider_key" text NOT NULL,
	"provider_version" text NOT NULL,
	"provider_event_id" text,
	"provider_entity_type" text NOT NULL,
	"provider_entity_id" text NOT NULL,
	"event_type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"payload_reference" text NOT NULL,
	"payload_hash" text NOT NULL,
	"schema_version" integer NOT NULL,
	"connector_version" text NOT NULL,
	"mapping_version" integer,
	"processing_status" "processing_status" NOT NULL,
	"processing_attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"deduplication_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "record_identifiers" (
	"workspace_id" text NOT NULL,
	"record_id" text NOT NULL,
	"method" text NOT NULL,
	"value" text NOT NULL,
	CONSTRAINT "record_identifiers_record_id_method_value_pk" PRIMARY KEY("record_id","method","value")
);
--> statement-breakpoint
CREATE TABLE "sync_cursors" (
	"workspace_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"kind" text NOT NULL,
	"cursor" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_cursors_connection_id_kind_pk" PRIMARY KEY("connection_id","kind")
);
--> statement-breakpoint
CREATE TABLE "sync_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"kind" text NOT NULL,
	"state" "sync_job_state" NOT NULL,
	"cursor" text,
	"records_fetched" integer DEFAULT 0 NOT NULL,
	"records_normalized" integer DEFAULT 0 NOT NULL,
	"duplicates" integer DEFAULT 0 NOT NULL,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"next_retry_at" timestamp with time zone,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"duration_ms" integer,
	"error_code" text
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"display_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "workspace_memberships" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" "workspace_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_memberships_workspace_id_user_id_pk" PRIMARY KEY("workspace_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"base_currency" text NOT NULL,
	"timezone" text NOT NULL,
	"locale" text NOT NULL,
	"is_demo" boolean DEFAULT false NOT NULL,
	"max_business_connections" integer DEFAULT 3 NOT NULL,
	"max_users" integer DEFAULT 5 NOT NULL,
	"max_locations" integer DEFAULT 3 NOT NULL,
	"history_days" integer DEFAULT 90 NOT NULL,
	"ai_enabled" boolean DEFAULT false NOT NULL,
	"advanced_insights" boolean DEFAULT false NOT NULL,
	"export_enabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "authority_policies" ADD CONSTRAINT "authority_policies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "canonical_records" ADD CONSTRAINT "canonical_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "canonical_records" ADD CONSTRAINT "canonical_records_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_credentials" ADD CONSTRAINT "connector_credentials_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_credentials" ADD CONSTRAINT "connector_credentials_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cross_connection_link_rules" ADD CONSTRAINT "cross_connection_link_rules_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cross_connection_link_rules" ADD CONSTRAINT "cross_connection_link_rules_from_connection_id_connections_id_fk" FOREIGN KEY ("from_connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cross_connection_link_rules" ADD CONSTRAINT "cross_connection_link_rules_to_connection_id_connections_id_fk" FOREIGN KEY ("to_connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_quality_issues" ADD CONSTRAINT "data_quality_issues_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_quality_issues" ADD CONSTRAINT "data_quality_issues_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mapping_profiles" ADD CONSTRAINT "mapping_profiles_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mapping_profiles" ADD CONSTRAINT "mapping_profiles_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_facts" ADD CONSTRAINT "metric_facts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "raw_ingestion_envelopes" ADD CONSTRAINT "raw_ingestion_envelopes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "raw_ingestion_envelopes" ADD CONSTRAINT "raw_ingestion_envelopes_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_identifiers" ADD CONSTRAINT "record_identifiers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_identifiers" ADD CONSTRAINT "record_identifiers_record_id_canonical_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."canonical_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_cursors" ADD CONSTRAINT "sync_cursors_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_cursors" ADD CONSTRAINT "sync_cursors_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_jobs" ADD CONSTRAINT "sync_jobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_jobs" ADD CONSTRAINT "sync_jobs_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_memberships" ADD CONSTRAINT "workspace_memberships_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_memberships" ADD CONSTRAINT "workspace_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_workspace_time_idx" ON "audit_log" USING btree ("workspace_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "canonical_records_external_ref_uq" ON "canonical_records" USING btree ("connection_id","provider_entity_type","provider_entity_id");--> statement-breakpoint
CREATE INDEX "canonical_records_type_time_idx" ON "canonical_records" USING btree ("workspace_id","canonical_type","occurred_at");--> statement-breakpoint
CREATE INDEX "connections_workspace_idx" ON "connections" USING btree ("workspace_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "dq_issue_key_uq" ON "data_quality_issues" USING btree ("workspace_id","issue_key");--> statement-breakpoint
CREATE UNIQUE INDEX "mapping_profiles_version_uq" ON "mapping_profiles" USING btree ("connection_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "raw_envelopes_dedup_uq" ON "raw_ingestion_envelopes" USING btree ("workspace_id","deduplication_key");--> statement-breakpoint
CREATE INDEX "raw_envelopes_status_idx" ON "raw_ingestion_envelopes" USING btree ("workspace_id","processing_status");--> statement-breakpoint
CREATE INDEX "record_identifiers_lookup_idx" ON "record_identifiers" USING btree ("workspace_id","method","value");--> statement-breakpoint
CREATE INDEX "sync_jobs_connection_idx" ON "sync_jobs" USING btree ("workspace_id","connection_id","started_at");