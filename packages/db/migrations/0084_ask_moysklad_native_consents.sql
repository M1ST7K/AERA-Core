-- Two independent owner consents: an encrypted MoySklad archive read grant
-- and this separate purpose-specific ASK first-party provider-field grant.
-- No authority to expose native payloads to an LLM or to mutate the provider.
CREATE TABLE "ask_moysklad_native_consents" (
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "connection_id" text NOT NULL REFERENCES "connections"("id") ON DELETE CASCADE,
  "collection" text NOT NULL,
  "purpose" text NOT NULL,
  "fields" jsonb NOT NULL,
  "approved_by" text NOT NULL,
  "approved_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "archive_approved_at" timestamptz NOT NULL,
  "revision" text NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  "revoked_at" timestamptz,
  CONSTRAINT "ask_moysklad_native_consents_pkey"
    PRIMARY KEY ("workspace_id","connection_id","collection","purpose"),
  CONSTRAINT "ask_moysklad_native_first_party_only"
    CHECK ("purpose" = 'first_party_answer')
);
--> statement-breakpoint
CREATE INDEX "ask_moysklad_native_expiry_idx"
  ON "ask_moysklad_native_consents" ("expires_at");
