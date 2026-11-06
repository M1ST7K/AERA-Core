-- E-mail reply SLA per workspace (AI Revenue R05, Core #353): target minutes and business hours
-- only, never mail content or addresses.
-- Rollback: DROP TABLE IF EXISTS "mail_sla_policies";
CREATE TABLE IF NOT EXISTS "mail_sla_policies" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "policy" jsonb NOT NULL,
  "updated_by" text NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail_sla_policies" ADD CONSTRAINT "mail_sla_policies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
