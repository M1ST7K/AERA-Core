-- Per-recipient cadence for recurring data-quality alerts. Existing clients retain 10 minutes.
ALTER TABLE "telegram_accounts" ADD COLUMN IF NOT EXISTS "data_alert_interval_minutes" integer NOT NULL DEFAULT 10;
--> statement-breakpoint
ALTER TABLE "telegram_accounts" ADD COLUMN IF NOT EXISTS "last_data_alert_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "max_accounts" ADD COLUMN IF NOT EXISTS "data_alert_interval_minutes" integer NOT NULL DEFAULT 10;
--> statement-breakpoint
ALTER TABLE "max_accounts" ADD COLUMN IF NOT EXISTS "last_data_alert_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "telegram_accounts" ADD CONSTRAINT "telegram_accounts_alert_interval_chk" CHECK ("data_alert_interval_minutes" IN (10,30,60,180,360,720,1440));
--> statement-breakpoint
ALTER TABLE "max_accounts" ADD CONSTRAINT "max_accounts_alert_interval_chk" CHECK ("data_alert_interval_minutes" IN (10,30,60,180,360,720,1440));
