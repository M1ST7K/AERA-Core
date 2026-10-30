-- Signals and reports to any channel (ТЗ 12): a notice in the cabinet is also copied to the
-- user's MAX chat (on by default once MAX is linked) and email (off until the user turns it on),
-- and each copy keeps what its send proved. Reports may now also go to email; the report channel
-- has no database check, so that needs no change here.
-- Rollback:
--   DROP TABLE IF EXISTS "notification_deliveries";
--   ALTER TABLE "user_notification_settings" DROP COLUMN IF EXISTS "channel_email";
--   ALTER TABLE "user_notification_settings" DROP COLUMN IF EXISTS "channel_max";
--   UPDATE "report_subscriptions" SET "status" = 'invalid', "enabled" = false WHERE "delivery_channel" = 'email';
ALTER TABLE "user_notification_settings" ADD COLUMN IF NOT EXISTS "channel_max" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "user_notification_settings" ADD COLUMN IF NOT EXISTS "channel_email" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "notification_deliveries" (
	"notification_id" text NOT NULL REFERENCES "public"."user_notifications"("id") ON DELETE cascade,
	"workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
	"channel" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"code" text,
	"provider_message_id" text,
	"next_attempt_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "notification_deliveries_notification_id_channel_pk" PRIMARY KEY("notification_id","channel"),
	CONSTRAINT "notification_deliveries_channel_check" CHECK ("channel" in ('max', 'email')),
	CONSTRAINT "notification_deliveries_status_check" CHECK ("status" in ('sent', 'retrying', 'sending', 'failed', 'unknown'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notification_deliveries_due_idx" ON "notification_deliveries" USING btree ("next_attempt_at") WHERE "status" in ('retrying', 'sending');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notification_deliveries_workspace_idx" ON "notification_deliveries" USING btree ("workspace_id");
