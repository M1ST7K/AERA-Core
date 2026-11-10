-- Global Airtable base request reservations. A short transaction reserves the
-- next request slot, rather than holding a PostgreSQL connection for HTTP/429.
-- No tenant data, provider response bodies, tokens or record content are stored.
CREATE TABLE "airtable_request_budgets" (
  "base_id" text PRIMARY KEY,
  "next_at" timestamptz NOT NULL,
  "blocked_until" timestamptz NOT NULL,
  "last_started_at" timestamptz NOT NULL,
  CONSTRAINT "airtable_request_base_id_valid"
    CHECK ("base_id" ~ '^app[A-Za-z0-9]{14}$')
);
