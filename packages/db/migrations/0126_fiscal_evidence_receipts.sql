-- Independent fiscal-evidence ledger. Receipts MUST NEVER become new "payment"
-- rows, and records from a different workspace can never be read or modified.
-- This is migration 0126 on the OFD branch. Core #569 is reserved for 0127.
-- Rollback: DROP TABLE IF EXISTS "fiscal_evidence_receipts";
CREATE TABLE IF NOT EXISTS "fiscal_evidence_receipts" (
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "source_key" text NOT NULL,
  "provider_id" text NOT NULL,
  "kkm_reg_id" text NOT NULL,
  "fiscal_drive_number" text NOT NULL,
  "fiscal_document_number" integer NOT NULL,
  "fiscal_sign" text NOT NULL,
  "operation" text NOT NULL,
  "total_minor" bigint NOT NULL,
  "cash_register_local_time" text NOT NULL,
  "ofd_received_at_utc" timestamptz NOT NULL,
  "fns_flc_status" text,
  "fiscal_validity" text NOT NULL,
  "items_coverage" text NOT NULL,
  "items" jsonb,
  "imported_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "fiscal_evidence_receipts_pk" PRIMARY KEY ("workspace_id", "source_key", "provider_id"),
  CONSTRAINT "fiscal_evidence_nonnegative_total" CHECK ("total_minor" >= 0),
  CONSTRAINT "fiscal_evidence_validity" CHECK ("fiscal_validity" IN ('accepted','not_confirmed')),
  CONSTRAINT "fiscal_evidence_items_coverage" CHECK ("items_coverage" IN ('provided','not_available')),
  CONSTRAINT "fiscal_evidence_operation" CHECK ("operation" IN ('sale','sale_refund','expense','expense_refund'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fiscal_evidence_workspace_time_idx"
  ON "fiscal_evidence_receipts" ("workspace_id", "ofd_received_at_utc");
