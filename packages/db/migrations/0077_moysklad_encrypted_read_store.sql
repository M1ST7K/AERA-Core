-- Tenant-isolated ciphertext snapshots and explicit read consent, not canonical finance.
-- Rollback: DROP TABLE IF EXISTS "moysklad_read_progress";
--           DROP TABLE IF EXISTS "moysklad_read_objects";
--           DROP TABLE IF EXISTS "moysklad_read_consents";
CREATE TABLE IF NOT EXISTS "moysklad_read_consents" (
  "workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
  "connection_id" text NOT NULL REFERENCES "public"."connections"("id") ON DELETE cascade,
  "approved_by" text NOT NULL,
  "approved_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "collections" jsonb NOT NULL,
  "enabled" boolean NOT NULL DEFAULT false,
  "revoked_at" timestamptz,
  PRIMARY KEY ("workspace_id","connection_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moysklad_read_consents_expiry_idx"
  ON "moysklad_read_consents"("expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "moysklad_read_objects" (
  "workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
  "connection_id" text NOT NULL REFERENCES "public"."connections"("id") ON DELETE cascade,
  "collection" text NOT NULL,
  "provider_id" text NOT NULL,
  "iv" text NOT NULL,
  "auth_tag" text NOT NULL,
  "ciphertext" text NOT NULL,
  "payload_hash" text NOT NULL,
  "seen_at" timestamptz NOT NULL,
  PRIMARY KEY ("workspace_id","connection_id","collection","provider_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moysklad_read_objects_connection_idx"
  ON "moysklad_read_objects"("workspace_id","connection_id","collection");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "moysklad_read_progress" (
  "workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
  "connection_id" text NOT NULL REFERENCES "public"."connections"("id") ON DELETE cascade,
  "collection" text NOT NULL,
  "next_offset" integer NOT NULL DEFAULT 0,
  CONSTRAINT "moysklad_read_progress_offset" CHECK ("next_offset" >= 0),
  "fetched_count" integer NOT NULL DEFAULT 0,
  "reported_total" integer,
  "state" text NOT NULL DEFAULT 'not_started',
  "checked_at" timestamptz NOT NULL,
  CONSTRAINT "moysklad_read_progress_state" CHECK ("state" IN ('not_started','partial','page_exhausted_unverified','provider_total_changed')),
  PRIMARY KEY ("workspace_id","connection_id","collection")
);
