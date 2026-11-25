-- Rollback: ALTER TABLE "ask_aera_messages" DROP COLUMN IF EXISTS "blocks";
-- Ask answer blocks (ADR-025 step 6): history renders the same cards after a reload.
ALTER TABLE "ask_aera_messages" ADD COLUMN IF NOT EXISTS "blocks" jsonb;
