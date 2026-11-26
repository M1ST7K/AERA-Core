-- This migration is intentionally AFTER 0126_fiscal_evidence_receipts.
-- Fail closed if an old release attempts to run it without that predecessor:
-- otherwise a later insertion of idx 0126 into the journal would be skipped.
DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = current_schema()
      AND table_name = 'fiscal_evidence_receipts'
  ) THEN
    RAISE EXCEPTION 'AERA migration 0127 requires fiscal evidence migration 0126';
  END IF;
END
$migration$;
--> statement-breakpoint
-- Global provider request cadence, scoped by SHA-256 of provider+credential.
-- No token, account id, customer content, or raw response is persisted.
-- Rollback: DROP TABLE IF EXISTS "provider_request_budgets";
CREATE TABLE IF NOT EXISTS "provider_request_budgets" (
  "scope_hash" text PRIMARY KEY,
  "last_started_at" timestamptz NOT NULL,
  "blocked_until" timestamptz NOT NULL
);
