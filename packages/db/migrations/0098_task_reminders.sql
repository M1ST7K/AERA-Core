-- Task reminders in the cabinet feed, push, MAX, e-mail and Telegram, with their own switch.
ALTER TABLE "user_notifications" DROP CONSTRAINT IF EXISTS "user_notifications_kind_check";
--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_kind_check" CHECK ("user_notifications"."kind" in ('digest', 'signal', 'data_problem', 'trial', 'task_reminder'));
--> statement-breakpoint
ALTER TABLE "user_notification_settings" ADD COLUMN IF NOT EXISTS "task_reminders" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_tasks_reminder_idx" ON "work_tasks" USING btree ("due_at") WHERE "status" = 'open' AND "reminder_minutes" IS NOT NULL AND "due_at" IS NOT NULL;
