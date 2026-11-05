-- MAX inbound webhook receipts: persistent dedup across API restarts and replicas.
-- The 90-second processing lease enables recovery after process death; outbound
-- ambiguity can still repeat a reply if the process dies between send and completion.
-- Rollback: DROP TABLE IF EXISTS "max_inbound_receipts";
CREATE TABLE IF NOT EXISTS "max_inbound_receipts" (
  "chat_id" text NOT NULL,
  "message_id" text NOT NULL,
  "state" text NOT NULL DEFAULT 'processing' CHECK ("state" IN ('processing', 'done')),
  "lease_until" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL,
  CONSTRAINT "max_inbound_receipts_pk" PRIMARY KEY ("chat_id", "message_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "max_inbound_receipts_created_idx" ON "max_inbound_receipts" ("created_at");
