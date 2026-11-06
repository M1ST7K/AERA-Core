-- ADR-023: separate explicit CRM/ERP write approval. All payloads/previews encrypted.
-- Rollback (pre-production only): DROP TABLE IF EXISTS external_write_events;
-- DROP TABLE IF EXISTS external_write_proposals;
CREATE TABLE IF NOT EXISTS "external_write_proposals" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE CASCADE,
  "connection_id" text NOT NULL REFERENCES "public"."connections"("id") ON DELETE CASCADE,
  "actor_id" text NOT NULL,
  "provider_key" text NOT NULL,
  "operation" text NOT NULL,
  "target_id" text NOT NULL,
  "provider_version" text NOT NULL,
  "exact_payload_hash" text NOT NULL,
  "preview_iv" text NOT NULL,
  "preview_tag" text NOT NULL,
  "preview_ciphertext" text NOT NULL,
  "request_iv" text NOT NULL,
  "request_tag" text NOT NULL,
  "request_ciphertext" text NOT NULL,
  "state" text NOT NULL DEFAULT 'draft',
  "created_at" timestamp with time zone NOT NULL,
  "presented_at" timestamp with time zone,
  "confirmed_at" timestamp with time zone,
  "expires_at" timestamp with time zone NOT NULL,
  "claimed_at" timestamp with time zone,
  "finished_at" timestamp with time zone,
  "provider_reference" text,
  "outcome_code" text,
  CONSTRAINT "external_write_operation_check" CHECK ("operation" IN ('create','update','delete','send','transition')),
  CONSTRAINT "external_write_state_check" CHECK ("state" IN ('draft','pending','approved','claimed','succeeded','failed','unknown','rejected')),
  CONSTRAINT "external_write_hash_check" CHECK ("exact_payload_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "external_write_proposals_workspace_actor_idx"
  ON "external_write_proposals" ("workspace_id", "actor_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "external_write_proposals_expiry_idx"
  ON "external_write_proposals" ("state", "expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "external_write_events" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE CASCADE,
  "proposal_id" text NOT NULL REFERENCES "public"."external_write_proposals"("id") ON DELETE CASCADE,
  "actor_id" text NOT NULL,
  "event" text NOT NULL,
  "occurred_at" timestamp with time zone NOT NULL,
  CONSTRAINT "external_write_event_check" CHECK ("event" IN ('prepared','presented','confirmed','claimed','succeeded','failed','unknown','rejected'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "external_write_events_workspace_idx"
  ON "external_write_events" ("workspace_id", "proposal_id", "occurred_at");
