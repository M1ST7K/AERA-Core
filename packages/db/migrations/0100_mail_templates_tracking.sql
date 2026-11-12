-- Letter templates with merge fields, and open tracking for letters sent from the cabinet.
CREATE TABLE IF NOT EXISTS "mail_templates" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "name" text NOT NULL,
  "subject" text DEFAULT '' NOT NULL,
  "body" text NOT NULL,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail_templates" ADD CONSTRAINT "mail_templates_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_templates_ws_idx" ON "mail_templates" USING btree ("workspace_id", "name");
--> statement-breakpoint
ALTER TABLE "mail_messages" ADD COLUMN IF NOT EXISTS "track_token" text;
--> statement-breakpoint
ALTER TABLE "mail_messages" ADD COLUMN IF NOT EXISTS "opened_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mail_messages" ADD COLUMN IF NOT EXISTS "open_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mail_messages_track_uq" ON "mail_messages" USING btree ("track_token");
