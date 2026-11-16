-- Durable, tenant-owned delivery issue marker: a failed outbound is actionable until
-- a later confirmed outbound success. Never infer recovery from equal timestamps.
ALTER TABLE "inbox_conversations" ADD COLUMN IF NOT EXISTS "delivery_failed" boolean NOT NULL DEFAULT false;
