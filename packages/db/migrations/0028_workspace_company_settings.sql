-- Company settings that used to live only in the owner's browser: line of business and the
-- reporting period they read reports by. Both stay null until chosen.
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "industry" text;
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "reporting_period" text;
--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT IF EXISTS "workspaces_industry_check";
--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_industry_check" CHECK ("workspaces"."industry" is null or "workspaces"."industry" in ('it_software', 'services', 'retail', 'ecommerce', 'finance', 'real_estate', 'other'));
--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT IF EXISTS "workspaces_reporting_period_check";
--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_reporting_period_check" CHECK ("workspaces"."reporting_period" is null or "workspaces"."reporting_period" in ('calendar_month', 'rolling_30', 'calendar_quarter'));
