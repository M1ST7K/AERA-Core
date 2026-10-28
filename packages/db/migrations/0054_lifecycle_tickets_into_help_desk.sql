-- Tickets now live only in the help desk (service_tickets, 0041). The early lifecycle ticket
-- tables and the lifecycle "agent" capacity fields duplicated it and were never deployed.
DROP TABLE IF EXISTS "lifecycle_ticket_messages";
--> statement-breakpoint
DROP TABLE IF EXISTS "lifecycle_tickets";
--> statement-breakpoint
DELETE FROM "lifecycle_resources" WHERE "kind" IN ('agent', 'sla_policy');
--> statement-breakpoint
ALTER TABLE "lifecycle_resources" DROP COLUMN IF EXISTS "skill";
--> statement-breakpoint
ALTER TABLE "lifecycle_resources" DROP COLUMN IF EXISTS "capacity";
