-- Multi-instance Airtable OAuth metadata/grant selection. The browser knows only
-- a random opaque id; this table stores its SHA-256 hash, authenticated ownership,
-- expiry, a fenced short lease and AES-256-GCM sealed metadata/tokens as JSONB.
-- No plaintext access/refresh token or table schema may be persisted here.
CREATE TABLE "airtable_pending_selections" (
  "selection_hash" text PRIMARY KEY,
  "workspace_id" text NOT NULL REFERENCES "workspaces" ("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "sealed_payload" jsonb NOT NULL,
  "version" integer NOT NULL DEFAULT 1,
  "expires_at" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL,
  "reservation_key" text,
  "reserved_until" timestamptz,
  CONSTRAINT "airtable_pending_selections_hash"
    CHECK ("selection_hash" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "airtable_pending_selections_lease_pair"
    CHECK (("reservation_key" IS NULL AND "reserved_until" IS NULL)
      OR ("reservation_key" IS NOT NULL AND "reserved_until" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "airtable_pending_selections_expires_idx"
  ON "airtable_pending_selections" ("expires_at");
