-- ADR-023: authenticated, one-time external CRM action approval ledger.
-- No third-party request bodies, secrets or PII snapshots are persisted.
-- Rollback: DROP TABLE IF EXISTS "external_write_proposals";
CREATE TABLE IF NOT EXISTS "external_write_proposals" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
  "actor_id" text NOT NULL,
  "connection_id" text NOT NULL REFERENCES "public"."connections"("id") ON DELETE cascade,
  "provider_key" text NOT NULL,
  "operation" text NOT NULL,
  "target_id" text NOT NULL,
  "exact_payload_hash" text NOT NULL,
  "expected_version" text,
  "presented_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "confirmed_at" timestamptz,
  "consumed_at" timestamptz,
  "status" text NOT NULL DEFAULT 'prepared',
  "outcome_at" timestamptz,
  CONSTRAINT "external_write_proposals_expiry" CHECK ("expires_at" > "presented_at"),
  CONSTRAINT "external_write_proposals_hash" CHECK ("exact_payload_hash" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "external_write_proposals_operation" CHECK ("operation" IN ('create','update','delete','send','transition')),
  CONSTRAINT "external_write_proposals_status" CHECK ("status" IN ('prepared','approved','claimed','rejected','unknown','succeeded','failed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "external_write_proposals_workspace_actor_idx"
  ON "external_write_proposals" ("workspace_id","actor_id","status");
