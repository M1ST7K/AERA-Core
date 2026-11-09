-- Purpose-specific, owner-controlled ASK read consent. This does not permit model
-- disclosure or external provider writes; only enumerated canonical fields.
CREATE TABLE "ask_field_read_consents" (
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "connection_id" text NOT NULL REFERENCES "connections"("id") ON DELETE CASCADE,
  "canonical_type" text NOT NULL,
  "purpose" text NOT NULL,
  "fields" jsonb NOT NULL,
  "approved_by" text NOT NULL,
  "approved_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "revision" text NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  "revoked_at" timestamptz,
  CONSTRAINT "ask_field_read_consents_pkey"
    PRIMARY KEY ("workspace_id", "connection_id", "canonical_type", "purpose"),
  CONSTRAINT "ask_field_read_consents_first_party_only"
    CHECK ("purpose" = 'first_party_answer')
);
--> statement-breakpoint
CREATE INDEX "ask_field_read_consents_expiry_idx"
  ON "ask_field_read_consents" ("expires_at");
