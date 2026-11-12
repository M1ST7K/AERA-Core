-- Two-way calendar sync over CalDAV (Apple iCloud, Яндекс, any CalDAV server).
ALTER TABLE "calendar_busy_sources" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'ics' NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "calendar_push_items" (
	"source_id" text NOT NULL REFERENCES "calendar_busy_sources"("id") ON DELETE cascade,
	"workspace_id" text NOT NULL,
	"event_id" text NOT NULL,
	"href" text NOT NULL,
	"etag" text,
	"fingerprint" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "calendar_push_items_pk" PRIMARY KEY ("source_id", "event_id")
);
