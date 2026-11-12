-- Manager mailboxes (IMAP/SMTP) and the mail they exchange with CRM contacts.
CREATE TABLE IF NOT EXISTS "mail_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"user_id" text NOT NULL,
	"address" text NOT NULL,
	"display_name" text,
	"imap_host" text NOT NULL,
	"imap_port" integer NOT NULL,
	"smtp_host" text NOT NULL,
	"smtp_port" integer NOT NULL,
	"credential" jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_error" text,
	"last_sync_at" timestamp with time zone,
	"cursors" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mail_accounts_address_uq" ON "mail_accounts" ("workspace_id","address");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_accounts_user_idx" ON "mail_accounts" ("workspace_id","user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mail_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"account_id" text NOT NULL REFERENCES "mail_accounts"("id") ON DELETE cascade,
	"message_id" text NOT NULL,
	"in_reply_to" text,
	"direction" text NOT NULL,
	"from_address" text NOT NULL,
	"from_name" text,
	"to" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"has_attachments" boolean DEFAULT false NOT NULL,
	"contact_id" text,
	"deal_id" text,
	"author_user_id" text,
	"status" text DEFAULT 'received' NOT NULL,
	"error" text,
	"sent_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mail_messages_message_uq" ON "mail_messages" ("account_id","message_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_messages_contact_idx" ON "mail_messages" ("workspace_id","contact_id","sent_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_messages_deal_idx" ON "mail_messages" ("workspace_id","deal_id","sent_at");
