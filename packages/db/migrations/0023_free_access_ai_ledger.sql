CREATE TYPE "public"."free_access_status" AS ENUM('ACTIVE', 'EXHAUSTED', 'CONVERTED');
--> statement-breakpoint
CREATE TYPE "public"."ai_allowance_bucket" AS ENUM('FREE_ALLOWANCE', 'PAID_PLAN_ALLOWANCE', 'ADDON_ALLOWANCE');
--> statement-breakpoint
CREATE TABLE "free_access" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "activated_at" timestamp with time zone NOT NULL,
  "first_brief_generated_at" timestamp with time zone,
  "first_brief_viewed_at" timestamp with time zone,
  "status" "free_access_status" DEFAULT 'ACTIVE' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "free_access" ADD CONSTRAINT "free_access_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "free_access_status_idx" ON "free_access" USING btree ("status");
--> statement-breakpoint
CREATE TABLE "ai_usage_events" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "bucket" "ai_allowance_bucket" NOT NULL,
  "at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_usage_events" ADD CONSTRAINT "ai_usage_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "ai_usage_events_workspace_time_idx" ON "ai_usage_events" USING btree ("workspace_id", "at");
--> statement-breakpoint
-- Eligible workspaces: First Brief already generated, or a historical trial grant exists.
-- trial_grants rows are not rewritten.
INSERT INTO "free_access" (
  "workspace_id",
  "activated_at",
  "first_brief_generated_at",
  "first_brief_viewed_at",
  "status"
)
SELECT
  w.id,
  COALESCE(generated.at, viewed.at, tg.granted_at, w.created_at),
  generated.at,
  viewed.at,
  CASE
    WHEN s.status = 'ACTIVE' AND s.current_period_end IS NOT NULL AND s.current_period_end > now()
      THEN 'CONVERTED'::free_access_status
    ELSE 'ACTIVE'::free_access_status
  END
FROM "workspaces" w
LEFT JOIN LATERAL (
  SELECT "at" FROM "audit_log"
  WHERE "workspace_id" = w.id AND "action" = 'first_revenue_brief_generated'
  ORDER BY "at" ASC
  LIMIT 1
) generated ON true
LEFT JOIN LATERAL (
  SELECT "at" FROM "audit_log"
  WHERE "workspace_id" = w.id AND "action" = 'first_revenue_brief_viewed'
  ORDER BY "at" ASC
  LIMIT 1
) viewed ON true
LEFT JOIN "trial_grants" tg ON tg.workspace_id = w.id
LEFT JOIN "subscriptions" s ON s.workspace_id = w.id
WHERE generated.at IS NOT NULL OR viewed.at IS NOT NULL OR tg.workspace_id IS NOT NULL
ON CONFLICT ("workspace_id") DO NOTHING;
