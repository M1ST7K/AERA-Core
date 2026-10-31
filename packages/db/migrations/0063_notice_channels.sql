-- ТЗ 12: общая доставка уведомлений. MAX-копии включены после привязки MAX;
-- email-копии выключены до явного включения пользователем. Web Push уже хранится отдельно
-- в web_push_subscriptions и не дублируется этой очередью.
-- Rollback:
--   DROP TABLE IF EXISTS "notification_deliveries";
--   ALTER TABLE "user_notification_settings" DROP COLUMN IF EXISTS "channel_email";
--   ALTER TABLE "user_notification_settings" DROP COLUMN IF EXISTS "channel_max";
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
