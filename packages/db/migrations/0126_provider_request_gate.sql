-- Global provider request cadence, scoped by SHA-256 of provider+credential.
-- No token, account id, customer content, or raw response is persisted.
-- Rollback: DROP TABLE IF EXISTS "provider_request_budgets";
CREATE TABLE IF NOT EXISTS "provider_request_budgets" (
  "scope_hash" text PRIMARY KEY,
  "last_started_at" timestamptz NOT NULL,
  "blocked_until" timestamptz NOT NULL
);
