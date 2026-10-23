-- CRM work around records (Major 4): tasks, notes and logged calls/meetings/emails. Each row
-- points at CRM records through `related` ([{ objectType, objectId }]); history goes to the
-- shared append-only crm_audit_events.
CREATE TABLE IF NOT EXISTS "crm_tasks" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "title" text NOT NULL,
  "description" text,
  "type" text NOT NULL,
  "status" text NOT NULL,
  "priority" text NOT NULL,
  "due_at" timestamp with time zone,
  "remind_at" timestamp with time zone,
  "owner_id" text NOT NULL,
  "related" jsonb NOT NULL,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "completed_at" timestamp with time zone,
  "version" integer NOT NULL,
  "deleted_at" timestamp with time zone,
  CONSTRAINT "crm_tasks_type_check" CHECK ("crm_tasks"."type" IN ('todo', 'call', 'email', 'meeting', 'follow_up')),
  CONSTRAINT "crm_tasks_status_check" CHECK ("crm_tasks"."status" IN ('open', 'done', 'cancelled')),
  CONSTRAINT "crm_tasks_priority_check" CHECK ("crm_tasks"."priority" IN ('normal', 'high'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_notes" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "body" text NOT NULL,
  "related" jsonb NOT NULL,
  "pinned" boolean NOT NULL,
  "author_id" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "version" integer NOT NULL,
  "deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crm_engagements" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "kind" text NOT NULL,
  "related" jsonb NOT NULL,
  "occurred_at" timestamp with time zone NOT NULL,
  "direction" text,
  "outcome" text,
  "duration_sec" integer,
  "subject" text,
  "body" text,
  "author_id" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "version" integer NOT NULL,
  "deleted_at" timestamp with time zone,
  CONSTRAINT "crm_engagements_kind_check" CHECK ("crm_engagements"."kind" IN ('call', 'meeting', 'email')),
  CONSTRAINT "crm_engagements_direction_check" CHECK ("crm_engagements"."direction" IS NULL OR "crm_engagements"."direction" IN ('inbound', 'outbound'))
);
--> statement-breakpoint
ALTER TABLE "crm_tasks" ADD CONSTRAINT "crm_tasks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_notes" ADD CONSTRAINT "crm_notes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_engagements" ADD CONSTRAINT "crm_engagements_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_tasks_workspace_due_idx" ON "crm_tasks" USING btree ("workspace_id", "status", "due_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_tasks_workspace_owner_idx" ON "crm_tasks" USING btree ("workspace_id", "owner_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_tasks_related_idx" ON "crm_tasks" USING gin ("related");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_notes_workspace_idx" ON "crm_notes" USING btree ("workspace_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_notes_related_idx" ON "crm_notes" USING gin ("related");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_engagements_workspace_idx" ON "crm_engagements" USING btree ("workspace_id", "occurred_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_engagements_related_idx" ON "crm_engagements" USING gin ("related");
