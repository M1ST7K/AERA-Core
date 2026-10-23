-- Cabinet views, merges and idempotent replays for the single CRM. Records live in crm_*.
CREATE TABLE IF NOT EXISTS "crm_cabinet_state" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "document" jsonb NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "crm_cabinet_state" ADD CONSTRAINT "crm_cabinet_state_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
