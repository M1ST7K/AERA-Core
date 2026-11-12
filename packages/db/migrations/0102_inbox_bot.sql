-- The chat bot of the shared inbox: greeting, out-of-hours reply and keyword answers.
CREATE TABLE IF NOT EXISTS "inbox_bot_settings" (
	"workspace_id" text PRIMARY KEY NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"settings" jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
