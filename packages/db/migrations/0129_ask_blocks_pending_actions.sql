-- Rollback: DROP TABLE IF EXISTS "ask_pending_actions"; ALTER TABLE "ask_aera_messages" DROP COLUMN IF EXISTS "blocks";
-- Ask answer blocks (ADR-025 step 6): history renders the same cards after a reload.
ALTER TABLE "ask_aera_messages" ADD COLUMN IF NOT EXISTS "blocks" jsonb;
--> statement-breakpoint
-- Ask pending actions (ADR-025 step 7): a proposal is confirmed by one atomic claim.
CREATE TABLE IF NOT EXISTS "ask_pending_actions" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "actor_id" text NOT NULL,
  "session_id" text NOT NULL,
  "tool" text NOT NULL,
  "risk" text NOT NULL,
  "args" jsonb NOT NULL,
  "args_hash" text NOT NULL,
  "preview" jsonb NOT NULL,
  "status" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "decided_at" timestamp with time zone,
  "result" jsonb,
  "failure" text,
  CONSTRAINT "ask_pending_actions_status_check" CHECK ("status" in ('proposed', 'confirmed', 'rejected', 'expired', 'failed', 'unknown', 'superseded'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ask_pending_actions_actor_idx" ON "ask_pending_actions" ("workspace_id", "actor_id", "created_at");
