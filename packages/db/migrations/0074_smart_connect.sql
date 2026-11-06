-- Smart Connect (Core #361, ТЗ v1.0 §10–11): server-side connect attempts and connection pauses.
-- Ids, states and safe codes only; never tokens, provider responses or customer data.
-- Rollback: DROP TABLE IF EXISTS "connection_pauses"; DROP TABLE IF EXISTS "connect_attempts";
CREATE TABLE IF NOT EXISTS "connect_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "actor_id" text NOT NULL,
  "provider_id" text NOT NULL,
  "method" text NOT NULL,
  "target_connection_id" text,
  "idempotency_key" text NOT NULL,
  "state" text NOT NULL,
  "failure_code" text,
  "connection_id" text,
  "manifest_version" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "connect_attempts_state_check" CHECK ("state" in ('WAITING_PROVIDER_AUTH', 'WAITING_API_KEY', 'WAITING_WEBHOOK', 'WAITING_INTEGRATOR', 'BLOCKED', 'COMPLETED_AUTHORIZED', 'CANCELLED', 'FAILED', 'EXPIRED'))
);
--> statement-breakpoint
ALTER TABLE "connect_attempts" ADD CONSTRAINT "connect_attempts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "connect_attempts_idempotency_idx" ON "connect_attempts" USING btree ("workspace_id","actor_id","idempotency_key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "connection_pauses" (
  "connection_id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "paused_by" text NOT NULL,
  "paused_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "connection_pauses" ADD CONSTRAINT "connection_pauses_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "connection_pauses" ADD CONSTRAINT "connection_pauses_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;
