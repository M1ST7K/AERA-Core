-- Service SLA v2: working hours and a paused clock while the ticket waits on the customer.
-- Existing policies keep 24/7 (business_hours null) and do not pause, so no deadline moves.
-- Rollback: ALTER TABLE "service_sla_policies" DROP COLUMN "business_hours", DROP COLUMN "pause_on_pending";
--           ALTER TABLE "service_tickets" DROP COLUMN "sla_paused_at", DROP COLUMN "sla_paused_minutes";
ALTER TABLE "service_sla_policies" ADD COLUMN IF NOT EXISTS "business_hours" jsonb;
--> statement-breakpoint
ALTER TABLE "service_sla_policies" ADD COLUMN IF NOT EXISTS "pause_on_pending" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "sla_paused_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "sla_paused_minutes" integer DEFAULT 0 NOT NULL;
