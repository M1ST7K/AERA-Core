-- Help desk (Major 8): SLA policies, tickets and their append-only history.
CREATE TABLE IF NOT EXISTS "service_sla_policies" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
  "name" text NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "targets" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_sla_policies_workspace_idx" ON "service_sla_policies" USING btree ("workspace_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "service_sla_policies_default_uq" ON "service_sla_policies" USING btree ("workspace_id") WHERE "service_sla_policies"."is_default";
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "service_tickets" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
  "number" integer NOT NULL,
  "subject" text NOT NULL,
  "description" text NOT NULL,
  "status" text NOT NULL,
  "priority" text NOT NULL,
  "channel" text NOT NULL,
  "assignee_user_id" text REFERENCES "public"."users"("id") ON DELETE set null,
  "contact_id" text,
  "company_id" text,
  "source_form_id" text,
  "tags" jsonb NOT NULL,
  "sla_policy_id" text REFERENCES "public"."service_sla_policies"("id") ON DELETE set null,
  "first_response_due_at" timestamp with time zone,
  "resolution_due_at" timestamp with time zone,
  "first_responded_at" timestamp with time zone,
  "solved_at" timestamp with time zone,
  "closed_at" timestamp with time zone,
  "created_by" text,
  "idempotency_key" text,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "service_tickets_status_check" CHECK ("service_tickets"."status" in ('new', 'open', 'pending', 'on_hold', 'solved', 'closed')),
  CONSTRAINT "service_tickets_priority_check" CHECK ("service_tickets"."priority" in ('low', 'normal', 'high', 'urgent'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "service_tickets_number_uq" ON "service_tickets" USING btree ("workspace_id","number");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "service_tickets_idempotency_uq" ON "service_tickets" USING btree ("workspace_id","idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_tickets_updated_idx" ON "service_tickets" USING btree ("workspace_id","updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_tickets_status_idx" ON "service_tickets" USING btree ("workspace_id","status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "service_ticket_events" (
  "id" text PRIMARY KEY NOT NULL,
  "seq" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
  "ticket_id" text NOT NULL REFERENCES "public"."service_tickets"("id") ON DELETE cascade,
  "kind" text NOT NULL,
  "actor_id" text,
  "origin" text NOT NULL,
  "correlation_id" text,
  "body" text,
  "data" jsonb NOT NULL,
  "at" timestamp with time zone NOT NULL,
  CONSTRAINT "service_ticket_events_origin_check" CHECK ("service_ticket_events"."origin" in ('user', 'workflow', 'integration', 'system', 'ai'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_ticket_events_ticket_idx" ON "service_ticket_events" USING btree ("ticket_id","at","seq");
--> statement-breakpoint
CREATE TRIGGER service_ticket_events_append_only
  BEFORE UPDATE OR DELETE ON "service_ticket_events"
  FOR EACH ROW EXECUTE FUNCTION aera_append_only();
