-- «Календарь»: meetings of managers and public booking links.
CREATE TABLE IF NOT EXISTS "calendar_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"owner_user_id" text NOT NULL,
	"title" text NOT NULL,
	"kind" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"location" text,
	"notes" text,
	"contact_id" text,
	"deal_id" text,
	"guest_name" text,
	"guest_email" text,
	"guest_phone" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "calendar_events_range_idx" ON "calendar_events" ("workspace_id", "starts_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_pages" (
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"owner_user_id" text NOT NULL,
	"slug" text NOT NULL,
	"enabled" boolean NOT NULL,
	"title" text NOT NULL,
	"duration_minutes" integer NOT NULL,
	"buffer_minutes" integer NOT NULL,
	"min_notice_minutes" integer NOT NULL,
	"horizon_days" integer NOT NULL,
	"timezone" text NOT NULL,
	"hours" jsonb NOT NULL,
	"create_deal" boolean NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_pages_owner_uq" ON "booking_pages" ("workspace_id", "owner_user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_pages_slug_uq" ON "booking_pages" ("slug");
