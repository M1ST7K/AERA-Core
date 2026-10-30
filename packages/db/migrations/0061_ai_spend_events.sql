-- AI spend (ТЗ 11): a volume-only ledger of model work per workspace (Ask AERA answers, call
-- transcription and call analysis). It keeps token counts and audio length, never prompts,
-- answers, recordings, model or provider names. Cost is computed at read time from prices the
-- operator sets, so a price change never rewrites history and a missing price stays unknown.
-- Rollback:
--   DROP TABLE IF EXISTS "ai_spend_events";
CREATE TABLE IF NOT EXISTS "ai_spend_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
	"kind" text NOT NULL,
	"subject_id" text,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"audio_ms" integer,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "ai_spend_events_kind_check" CHECK ("kind" in ('ask', 'call_transcription', 'call_analysis')),
	CONSTRAINT "ai_spend_events_volume_check" CHECK (coalesce("prompt_tokens", 0) >= 0 and coalesce("completion_tokens", 0) >= 0 and coalesce("audio_ms", 0) >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_spend_events_workspace_time_idx" ON "ai_spend_events" USING btree ("workspace_id","at");
