-- Stale-deal thresholds per workspace (AI Revenue R04, Core #353). Pipeline/stage ids, day counts
-- and native field names only, never PII.
-- Rollback: DROP TABLE IF EXISTS "stale_deal_policies";
CREATE TABLE IF NOT EXISTS "stale_deal_policies" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "policy" jsonb NOT NULL,
  "updated_by" text NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "stale_deal_policies" ADD CONSTRAINT "stale_deal_policies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
