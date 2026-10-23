-- Work system of record: tasks, notes, activities, records, files, import/export,
-- duplicates and saved views. Every row carries workspace_id. Timestamps are ISO-8601 UTC text.
CREATE TABLE "work_activities" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"type" text NOT NULL,
	"recognised" boolean NOT NULL,
	"occurred_at" text NOT NULL,
	"title" text,
	"summary" text,
	"actor_id" text,
	"origin" text,
	"correlation_id" text
);
--> statement-breakpoint
CREATE TABLE "work_attachments" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"file_name" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"content_base64" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_duplicate_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"suggestion_id" text NOT NULL,
	"action" text NOT NULL,
	"actor_id" text NOT NULL,
	"at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_duplicates" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"entity_type" text NOT NULL,
	"survivor_id" text NOT NULL,
	"duplicate_id" text NOT NULL,
	"fields" jsonb NOT NULL,
	"deterministic" boolean NOT NULL,
	"policy" text NOT NULL,
	"status" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_exports" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"status" text NOT NULL,
	"entity_type" text NOT NULL,
	"format" text NOT NULL,
	"filter" jsonb NOT NULL,
	"content_base64" text NOT NULL,
	"content_type" text NOT NULL,
	"file_name" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_idempotency" (
	"workspace_id" text NOT NULL,
	"key" text NOT NULL,
	"hash" text NOT NULL,
	"status" integer NOT NULL,
	"body" jsonb NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "work_idempotency_workspace_id_key_pk" PRIMARY KEY("workspace_id","key")
);
--> statement-breakpoint
CREATE TABLE "work_imports" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"status" text NOT NULL,
	"entity_type" text NOT NULL,
	"mode" text NOT NULL,
	"format" text NOT NULL,
	"file_name" text NOT NULL,
	"accepted_rows" integer NOT NULL,
	"rejected_rows" integer NOT NULL,
	"issues" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_links" (
	"workspace_id" text NOT NULL,
	"from_type" text NOT NULL,
	"from_id" text NOT NULL,
	"to_type" text NOT NULL,
	"to_id" text NOT NULL,
	CONSTRAINT "work_links_workspace_id_from_type_from_id_to_type_to_id_pk" PRIMARY KEY("workspace_id","from_type","from_id","to_type","to_id")
);
--> statement-breakpoint
CREATE TABLE "work_notes" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"body" text NOT NULL,
	"format" text NOT NULL,
	"author_id" text NOT NULL,
	"version" integer NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_records" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"entity_type" text NOT NULL,
	"external_id" text,
	"email" text,
	"domain" text,
	"sku" text,
	"fields" jsonb NOT NULL,
	"tags" jsonb NOT NULL,
	"stage" text,
	"version" integer NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"type" text NOT NULL,
	"status" text NOT NULL,
	"due_at" text,
	"reminder_minutes" integer,
	"owner_id" text,
	"origin" text NOT NULL,
	"version" integer NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"created_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_views" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"target" text NOT NULL,
	"query" jsonb NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "work_activities" ADD CONSTRAINT "work_activities_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_attachments" ADD CONSTRAINT "work_attachments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_duplicate_events" ADD CONSTRAINT "work_duplicate_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_duplicates" ADD CONSTRAINT "work_duplicates_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_exports" ADD CONSTRAINT "work_exports_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_idempotency" ADD CONSTRAINT "work_idempotency_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_imports" ADD CONSTRAINT "work_imports_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_links" ADD CONSTRAINT "work_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_notes" ADD CONSTRAINT "work_notes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_records" ADD CONSTRAINT "work_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_tasks" ADD CONSTRAINT "work_tasks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "work_views" ADD CONSTRAINT "work_views_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "work_activities_workspace_idx" ON "work_activities" USING btree ("workspace_id","occurred_at");
--> statement-breakpoint
CREATE INDEX "work_attachments_workspace_idx" ON "work_attachments" USING btree ("workspace_id");
--> statement-breakpoint
CREATE INDEX "work_duplicate_events_workspace_idx" ON "work_duplicate_events" USING btree ("workspace_id");
--> statement-breakpoint
CREATE INDEX "work_duplicates_workspace_idx" ON "work_duplicates" USING btree ("workspace_id","status");
--> statement-breakpoint
CREATE INDEX "work_exports_workspace_idx" ON "work_exports" USING btree ("workspace_id");
--> statement-breakpoint
CREATE INDEX "work_imports_workspace_idx" ON "work_imports" USING btree ("workspace_id");
--> statement-breakpoint
CREATE INDEX "work_links_target_idx" ON "work_links" USING btree ("workspace_id","to_type","to_id");
--> statement-breakpoint
CREATE INDEX "work_notes_workspace_idx" ON "work_notes" USING btree ("workspace_id");
--> statement-breakpoint
CREATE INDEX "work_records_workspace_idx" ON "work_records" USING btree ("workspace_id","entity_type");
--> statement-breakpoint
CREATE INDEX "work_records_email_idx" ON "work_records" USING btree ("workspace_id","email");
--> statement-breakpoint
CREATE INDEX "work_records_domain_idx" ON "work_records" USING btree ("workspace_id","domain");
--> statement-breakpoint
CREATE INDEX "work_records_sku_idx" ON "work_records" USING btree ("workspace_id","sku");
--> statement-breakpoint
CREATE INDEX "work_tasks_workspace_idx" ON "work_tasks" USING btree ("workspace_id","updated_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "work_views_user_idx" ON "work_views" USING btree ("workspace_id","user_id","id");
