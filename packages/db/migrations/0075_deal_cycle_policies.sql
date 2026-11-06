-- «Цикл сделки» stage pairs per workspace (Core #364): pipeline and stage ids only, never PII.
-- Rollback: DROP TABLE IF EXISTS "deal_cycle_policies";
CREATE TABLE IF NOT EXISTS "deal_cycle_policies" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "policy" jsonb NOT NULL,
  "updated_by" text NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deal_cycle_policies" ADD CONSTRAINT "deal_cycle_policies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
