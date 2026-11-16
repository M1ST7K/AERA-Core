-- Track whether a verified customer message still awaits a human answer.
-- Reading a message or automatic bot replies must never count as a human response.
ALTER TABLE "inbox_conversations"
  ADD COLUMN IF NOT EXISTS "needs_human_reply" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- Existing chats: use trusted inbound event timestamps and explicit successful
-- human-authored sends, never presentation text or a provider's unknown status.
UPDATE "inbox_conversations" c
SET "needs_human_reply" = true
WHERE c."last_inbound_at" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "inbox_messages" m
    WHERE m."workspace_id" = c."workspace_id"
      AND m."conversation_id" = c."id"
      AND m."direction" = 'out'
      AND m."status" = 'sent'
      AND m."author_user_id" IS NOT NULL
      AND m."sent_at" >= c."last_inbound_at"
  );
