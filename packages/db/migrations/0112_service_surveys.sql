-- NPS / CSAT surveys by personal link. Only the SHA-256 of a link token is stored.
-- Rollback: DROP TABLE IF EXISTS "service_survey_requests", "service_survey_settings";
CREATE TABLE IF NOT EXISTS "service_survey_settings" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "csat_on_solve" boolean DEFAULT false NOT NULL,
  "follow_up_low_scores" boolean DEFAULT true NOT NULL,
  "nps_question" text NOT NULL,
  "csat_question" text NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "service_survey_settings" ADD CONSTRAINT "service_survey_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "service_survey_requests" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "kind" text NOT NULL,
  "token_hash" text NOT NULL,
  "ticket_id" text,
  "recipient" text,
  "question" text NOT NULL,
  "created_by" text,
  "created_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "answered_at" timestamp with time zone,
  "score" integer,
  "comment" text,
  "feedback_id" text,
  "follow_up_ticket_id" text,
  CONSTRAINT "service_survey_requests_kind_check" CHECK ("kind" in ('nps', 'csat')),
  CONSTRAINT "service_survey_requests_score_check" CHECK ("score" is null or ("kind" = 'nps' and "score" between 0 and 10) or ("kind" = 'csat' and "score" between 1 and 5))
);
--> statement-breakpoint
ALTER TABLE "service_survey_requests" ADD CONSTRAINT "service_survey_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "service_survey_requests" ADD CONSTRAINT "service_survey_requests_ticket_id_service_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."service_tickets"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "service_survey_requests_token_uq" ON "service_survey_requests" USING btree ("token_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_survey_requests_workspace_idx" ON "service_survey_requests" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_survey_requests_ticket_idx" ON "service_survey_requests" USING btree ("workspace_id","ticket_id");
