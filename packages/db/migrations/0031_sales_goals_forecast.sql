-- Major 6: sales goals (targets; progress is computed, never stored) and append-only forecast
-- calls. Goals are archived, not deleted; one active goal per metric, scope, owner and period.
CREATE TABLE IF NOT EXISTS "sales_goals" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "metric" text NOT NULL,
  "scope" text NOT NULL,
  "owner_user_id" text,
  "period_kind" text NOT NULL,
  "period_start" text NOT NULL,
  "target" integer NOT NULL,
  "currency" text,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "archived_at" timestamp with time zone,
  CONSTRAINT "sales_goals_metric_check" CHECK ("sales_goals"."metric" in ('verified_paid_revenue', 'net_verified_revenue', 'completed_outcomes')),
  CONSTRAINT "sales_goals_scope_check" CHECK (("sales_goals"."scope" = 'workspace' and "sales_goals"."owner_user_id" is null) or ("sales_goals"."scope" = 'user' and "sales_goals"."owner_user_id" is not null)),
  CONSTRAINT "sales_goals_period_kind_check" CHECK ("sales_goals"."period_kind" in ('month', 'quarter')),
  CONSTRAINT "sales_goals_target_check" CHECK ("sales_goals"."target" > 0)
);
--> statement-breakpoint
ALTER TABLE "sales_goals" DROP CONSTRAINT IF EXISTS "sales_goals_workspace_id_workspaces_id_fk";
--> statement-breakpoint
ALTER TABLE "sales_goals" ADD CONSTRAINT "sales_goals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sales_goals_workspace_idx" ON "sales_goals" USING btree ("workspace_id","period_start");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sales_goals_active_key_uq" ON "sales_goals" USING btree ("workspace_id","metric","scope",coalesce("owner_user_id", ''),"period_start") WHERE "sales_goals"."archived_at" is null;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "forecast_submissions" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "user_id" text NOT NULL,
  "period_start" text NOT NULL,
  "amount_minor" integer NOT NULL,
  "currency" text NOT NULL,
  "note" text,
  "submitted_at" timestamp with time zone NOT NULL,
  CONSTRAINT "forecast_submissions_amount_check" CHECK ("forecast_submissions"."amount_minor" >= 0)
);
--> statement-breakpoint
ALTER TABLE "forecast_submissions" DROP CONSTRAINT IF EXISTS "forecast_submissions_workspace_id_workspaces_id_fk";
--> statement-breakpoint
ALTER TABLE "forecast_submissions" ADD CONSTRAINT "forecast_submissions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "forecast_submissions_period_idx" ON "forecast_submissions" USING btree ("workspace_id","period_start","submitted_at");
