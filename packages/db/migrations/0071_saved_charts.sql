-- Saved chart specs («Сохранить в дашборд», Core #344). Immutable live queries over canonical
-- metrics: the spec holds enumerations and ids only, never PII. One spec per owner/visibility.
-- Rollback: DROP TABLE IF EXISTS "saved_charts";
CREATE TABLE IF NOT EXISTS "saved_charts" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "owner_user_id" text NOT NULL,
  "title" text NOT NULL,
  "visibility" "analytics_view_visibility" NOT NULL,
  "origin" text NOT NULL CHECK ("origin" IN ('ask_aera', 'explorer')),
  "spec" jsonb NOT NULL,
  "spec_hash" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "saved_charts" ADD CONSTRAINT "saved_charts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "saved_charts_workspace_idx" ON "saved_charts" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "saved_charts_owner_spec_idx" ON "saved_charts" USING btree ("workspace_id","owner_user_id","visibility","spec_hash");
