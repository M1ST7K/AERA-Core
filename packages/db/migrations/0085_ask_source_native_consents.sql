-- Cross-provider native REST resource grants: scoped to owner, source, resource,
-- immutable read endpoint digest, first-party purpose and short TTL.
CREATE TABLE "ask_source_native_consents" (
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "connection_id" text NOT NULL REFERENCES "connections"("id") ON DELETE CASCADE,
  "resource_key" text NOT NULL,
  "purpose" text NOT NULL,
  "fields" jsonb NOT NULL,
  "config_digest" text NOT NULL,
  "approved_by" text NOT NULL,
  "approved_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "revision" text NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  "revoked_at" timestamptz,
  CONSTRAINT "ask_source_native_consents_pkey"
    PRIMARY KEY ("workspace_id","connection_id","resource_key","purpose"),
  CONSTRAINT "ask_source_native_first_party_only"
    CHECK ("purpose" = 'first_party_answer')
);
--> statement-breakpoint
CREATE INDEX "ask_source_native_expiry_idx"
  ON "ask_source_native_consents" ("expires_at");
