-- AI credits: an event can take more than one credit (a call costs one per started minute).
ALTER TABLE "ai_usage_events" ADD COLUMN IF NOT EXISTS "units" integer DEFAULT 1 NOT NULL;
