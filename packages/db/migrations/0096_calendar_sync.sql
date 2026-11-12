-- Calendar sync, step 1 (iCal): AERA meetings as a subscription feed and busy time
-- from Google, Outlook or Apple calendars read by their secret iCal address.
CREATE TABLE IF NOT EXISTS "calendar_feeds" (
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"owner_user_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"credential" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "calendar_feeds_owner_uq" ON "calendar_feeds" ("workspace_id", "owner_user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "calendar_feeds_token_uq" ON "calendar_feeds" ("token_hash");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "calendar_busy_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"owner_user_id" text NOT NULL,
	"provider" text NOT NULL,
	"label" text NOT NULL,
	"credential" jsonb NOT NULL,
	"status" text NOT NULL,
	"last_error" text,
	"last_sync_at" timestamp with time zone,
	"block_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "calendar_busy_sources_owner_idx" ON "calendar_busy_sources" ("workspace_id", "owner_user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "calendar_busy_blocks" (
	"source_id" text NOT NULL REFERENCES "calendar_busy_sources"("id") ON DELETE cascade,
	"workspace_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "calendar_busy_blocks_range_idx" ON "calendar_busy_blocks" ("workspace_id", "owner_user_id", "starts_at");
