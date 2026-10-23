CREATE TABLE "lifecycle_effects" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"action" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text NOT NULL,
	"confirmation" text NOT NULL,
	"actor_id" text NOT NULL,
	"audit_id" text NOT NULL,
	"provider_event_id" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "lifecycle_effects_status_check" CHECK ("lifecycle_effects"."status" in ('queued', 'accepted', 'not_configured'))
);
--> statement-breakpoint
CREATE TABLE "lifecycle_feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"score" integer NOT NULL,
	"ticket_id" text,
	"subject_id" text,
	"responded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "lifecycle_feedback_score_check" CHECK (("lifecycle_feedback"."kind" = 'nps' and "lifecycle_feedback"."score" between -100 and 100) or ("lifecycle_feedback"."kind" = 'csat' and "lifecycle_feedback"."score" between 1 and 5) or ("lifecycle_feedback"."kind" = 'ces' and "lifecycle_feedback"."score" between 1 and 7))
);
--> statement-breakpoint
CREATE TABLE "lifecycle_health_factors" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"subject_id" text NOT NULL,
	"factor" text NOT NULL,
	"evidence" text NOT NULL,
	"weight" integer NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "lifecycle_health_evidence_check" CHECK (char_length("lifecycle_health_factors"."evidence") > 0 and "lifecycle_health_factors"."weight" between 0 and 100)
);
--> statement-breakpoint
CREATE TABLE "lifecycle_portal_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lifecycle_provider_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"kind" text NOT NULL,
	"amount_minor" integer,
	"currency" text,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "lifecycle_provider_events_kind_check" CHECK ("lifecycle_provider_events"."kind" in ('acceptance', 'ad_spend', 'payment') and (("lifecycle_provider_events"."kind" = 'acceptance' and "lifecycle_provider_events"."amount_minor" is null) or ("lifecycle_provider_events"."kind" <> 'acceptance' and "lifecycle_provider_events"."amount_minor" is not null and "lifecycle_provider_events"."amount_minor" >= 0 and "lifecycle_provider_events"."currency" ~ '^[A-Z]{3}$')))
);
--> statement-breakpoint
CREATE TABLE "lifecycle_resources" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"status" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"form_id" text,
	"parent_id" text,
	"variant_key" text,
	"goal" text,
	"budget_minor" integer,
	"currency" text,
	"channel" text,
	"skill" text,
	"capacity" integer,
	"duration_seconds" integer,
	"body" text,
	"tokens" jsonb,
	"assets" jsonb,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"coverage_bps" integer,
	"source" text,
	"publish_state" text,
	CONSTRAINT "lifecycle_resources_money_check" CHECK (("lifecycle_resources"."budget_minor" is null or "lifecycle_resources"."budget_minor" >= 0) and ("lifecycle_resources"."currency" is null or "lifecycle_resources"."currency" ~ '^[A-Z]{3}$') and ("lifecycle_resources"."coverage_bps" is null or ("lifecycle_resources"."coverage_bps" >= 0 and "lifecycle_resources"."coverage_bps" <= 10000)))
);
--> statement-breakpoint
CREATE TABLE "lifecycle_segment_members" (
	"workspace_id" text NOT NULL,
	"segment_id" text NOT NULL,
	"subject_id" text NOT NULL,
	"rule_id" text,
	"evaluated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "lifecycle_segment_members_workspace_id_segment_id_subject_id_pk" PRIMARY KEY("workspace_id","segment_id","subject_id")
);
--> statement-breakpoint
CREATE TABLE "lifecycle_segments" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"mode" text NOT NULL,
	"rules" jsonb,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "lifecycle_segments_mode_check" CHECK ("lifecycle_segments"."mode" in ('static', 'dynamic'))
);
--> statement-breakpoint
CREATE TABLE "lifecycle_subjects" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"display_name" text NOT NULL,
	"attributes" jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lifecycle_ticket_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"ticket_id" text NOT NULL,
	"channel" text NOT NULL,
	"body" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lifecycle_tickets" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"subject" text NOT NULL,
	"status" text NOT NULL,
	"channel" text NOT NULL,
	"customer_id" text NOT NULL,
	"assignee_id" text,
	"skill" text,
	"opened_at" timestamp with time zone NOT NULL,
	"due_at" timestamp with time zone,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "lifecycle_effects" ADD CONSTRAINT "lifecycle_effects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lifecycle_feedback" ADD CONSTRAINT "lifecycle_feedback_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lifecycle_health_factors" ADD CONSTRAINT "lifecycle_health_factors_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lifecycle_portal_grants" ADD CONSTRAINT "lifecycle_portal_grants_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lifecycle_provider_events" ADD CONSTRAINT "lifecycle_provider_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lifecycle_resources" ADD CONSTRAINT "lifecycle_resources_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lifecycle_segment_members" ADD CONSTRAINT "lifecycle_segment_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lifecycle_segments" ADD CONSTRAINT "lifecycle_segments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lifecycle_subjects" ADD CONSTRAINT "lifecycle_subjects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lifecycle_ticket_messages" ADD CONSTRAINT "lifecycle_ticket_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lifecycle_tickets" ADD CONSTRAINT "lifecycle_tickets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "lifecycle_effects_idempotency_idx" ON "lifecycle_effects" USING btree ("workspace_id","idempotency_key");
--> statement-breakpoint
CREATE INDEX "lifecycle_effects_resource_idx" ON "lifecycle_effects" USING btree ("workspace_id","resource_id");
--> statement-breakpoint
CREATE INDEX "lifecycle_feedback_workspace_idx" ON "lifecycle_feedback" USING btree ("workspace_id","kind");
--> statement-breakpoint
CREATE INDEX "lifecycle_health_workspace_idx" ON "lifecycle_health_factors" USING btree ("workspace_id","subject_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "lifecycle_portal_grants_token_idx" ON "lifecycle_portal_grants" USING btree ("token_hash");
--> statement-breakpoint
CREATE INDEX "lifecycle_portal_grants_workspace_idx" ON "lifecycle_portal_grants" USING btree ("workspace_id","customer_id");
--> statement-breakpoint
CREATE INDEX "lifecycle_provider_events_resource_idx" ON "lifecycle_provider_events" USING btree ("workspace_id","resource_id");
--> statement-breakpoint
CREATE INDEX "lifecycle_resources_workspace_kind_idx" ON "lifecycle_resources" USING btree ("workspace_id","kind","updated_at");
--> statement-breakpoint
CREATE INDEX "lifecycle_segments_workspace_idx" ON "lifecycle_segments" USING btree ("workspace_id","updated_at");
--> statement-breakpoint
CREATE INDEX "lifecycle_subjects_workspace_idx" ON "lifecycle_subjects" USING btree ("workspace_id","updated_at");
--> statement-breakpoint
CREATE INDEX "lifecycle_ticket_messages_ticket_idx" ON "lifecycle_ticket_messages" USING btree ("workspace_id","ticket_id","at");
--> statement-breakpoint
CREATE INDEX "lifecycle_tickets_workspace_idx" ON "lifecycle_tickets" USING btree ("workspace_id","opened_at");
