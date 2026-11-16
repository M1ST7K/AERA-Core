-- The manager SLA follows real customer inbound events, not bot/outbound replies.
-- Backfill from trusted stored provider messages, never from preview text.
ALTER TABLE "inbox_conversations"
  ADD COLUMN IF NOT EXISTS "last_inbound_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "inbox_conversations" c
SET "last_inbound_at" = inbound."last_at"
FROM (
  SELECT "workspace_id", "conversation_id", max("sent_at") AS "last_at"
  FROM "inbox_messages"
  WHERE "direction" = 'in'
  GROUP BY "workspace_id", "conversation_id"
) inbound
WHERE c."workspace_id" = inbound."workspace_id"
  AND c."id" = inbound."conversation_id"
  AND c."last_inbound_at" IS NULL;
