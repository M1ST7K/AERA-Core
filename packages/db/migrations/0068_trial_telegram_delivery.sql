-- Trial-only Telegram notice copies use the existing durable delivery ledger.
-- Do not duplicate Telegram business digests and alerts from the Telegram scheduler.
-- Rollback: delete/retain historical telegram copies according to retention policy,
-- then replace this constraint with ('max', 'email'); never drop the ledger table.
ALTER TABLE "notification_deliveries" DROP CONSTRAINT IF EXISTS "notification_deliveries_channel_check";
--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_channel_check"
  CHECK ("channel" in ('max', 'email', 'telegram'));
