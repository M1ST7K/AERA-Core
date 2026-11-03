-- Help-desk topic catalog and ticket tag provenance. A missing catalog row means the
-- built-in list. The model may only pick an id from the catalog; invented names stay untagged.
-- Rollback:
--   ALTER TABLE "ai_spend_events" DROP CONSTRAINT IF EXISTS "ai_spend_events_kind_check";
--   ALTER TABLE "ai_spend_events" ADD CONSTRAINT "ai_spend_events_kind_check" CHECK ("kind" in ('ask', 'call_transcription', 'call_analysis'));
--   ALTER TABLE "service_tickets" DROP CONSTRAINT IF EXISTS "service_tickets_tags_origin_check";
--   ALTER TABLE "service_tickets" DROP COLUMN IF EXISTS "topic_id";
--   ALTER TABLE "service_tickets" DROP COLUMN IF EXISTS "tags_origin";
--   DROP TABLE IF EXISTS "service_topic_catalogs";
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "tags_origin" text;
--> statement-breakpoint
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "topic_id" text;
--> statement-breakpoint
ALTER TABLE "service_tickets" DROP CONSTRAINT IF EXISTS "service_tickets_tags_origin_check";
--> statement-breakpoint
ALTER TABLE "service_tickets" ADD CONSTRAINT "service_tickets_tags_origin_check" CHECK ("tags_origin" IS NULL OR "tags_origin" IN ('ai', 'user'));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "service_topic_catalogs" (
  "workspace_id" text PRIMARY KEY NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "topics" jsonb NOT NULL,
  "updated_at" timestamptz NOT NULL
);
--> statement-breakpoint
-- Classification of a ticket is billed like other LLM work (tokens only).
ALTER TABLE "ai_spend_events" DROP CONSTRAINT IF EXISTS "ai_spend_events_kind_check";
--> statement-breakpoint
ALTER TABLE "ai_spend_events" ADD CONSTRAINT "ai_spend_events_kind_check" CHECK ("kind" in ('ask', 'call_transcription', 'call_analysis', 'ticket_classify'));
