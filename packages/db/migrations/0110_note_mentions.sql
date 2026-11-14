-- @mentions in notes and comments on deals, clients and companies: a notice for the mentioned colleague, with its own switch.
ALTER TABLE "user_notifications" DROP CONSTRAINT IF EXISTS "user_notifications_kind_check";
--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_kind_check" CHECK ("user_notifications"."kind" in ('digest', 'signal', 'data_problem', 'trial', 'task_reminder', 'mention'));
--> statement-breakpoint
ALTER TABLE "user_notification_settings" ADD COLUMN IF NOT EXISTS "mentions" boolean DEFAULT true NOT NULL;
