-- Shared inbox: customer chats from a workspace's own Telegram/MAX bots and Wazzup (WhatsApp,
-- Instagram, Telegram, VK, Avito), linked to CRM contacts and deals.
CREATE TABLE IF NOT EXISTS "inbox_channels" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"provider" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"external_id" text,
	"credential" jsonb NOT NULL,
	"webhook_secret_digest" text NOT NULL,
	"auto_create_deal" boolean DEFAULT true NOT NULL,
	"last_error" text,
	"last_inbound_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_channels_workspace_idx" ON "inbox_channels" ("workspace_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "inbox_conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"channel_id" text NOT NULL REFERENCES "inbox_channels"("id") ON DELETE cascade,
	"transport" text NOT NULL,
	"external_channel_id" text DEFAULT '' NOT NULL,
	"external_chat_id" text NOT NULL,
	"title" text NOT NULL,
	"phone" text,
	"username" text,
	"contact_id" text,
	"deal_id" text,
	"assignee_user_id" text,
	"status" text DEFAULT 'open' NOT NULL,
	"unread_count" integer DEFAULT 0 NOT NULL,
	"last_message_at" timestamp with time zone NOT NULL,
	"last_message_preview" text DEFAULT '' NOT NULL,
	"last_direction" text DEFAULT 'in' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "inbox_conversations_chat_uq" ON "inbox_conversations" ("channel_id","external_channel_id","external_chat_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_conversations_workspace_idx" ON "inbox_conversations" ("workspace_id","last_message_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_conversations_contact_idx" ON "inbox_conversations" ("workspace_id","contact_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_conversations_deal_idx" ON "inbox_conversations" ("workspace_id","deal_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "inbox_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"conversation_id" text NOT NULL REFERENCES "inbox_conversations"("id") ON DELETE cascade,
	"direction" text NOT NULL,
	"external_message_id" text,
	"body" text DEFAULT '' NOT NULL,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"author_user_id" text,
	"author_name" text,
	"status" text NOT NULL,
	"error" text,
	"sent_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "inbox_messages_external_uq" ON "inbox_messages" ("conversation_id","external_message_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_messages_conversation_idx" ON "inbox_messages" ("conversation_id","sent_at");
