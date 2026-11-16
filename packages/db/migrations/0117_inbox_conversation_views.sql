-- User-managed workspace-specific chat labels and reversible hide state.
-- The provider archive and messages remain immutable. IDs may represent virtual Wazzup Label chats.
CREATE TABLE IF NOT EXISTS "inbox_conversation_views" (
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "conversation_id" text NOT NULL,
  "display_name" text,
  "hidden_at" timestamp with time zone,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "inbox_conversation_views_pkey" PRIMARY KEY ("workspace_id","conversation_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_conversation_views_workspace_idx" ON "inbox_conversation_views" ("workspace_id");
