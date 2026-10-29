-- People's answers on the payment check: link a payment to an outcome, confirm the automatic
-- match, or mark it as not from a customer. One row per payment; undo deletes the row.
CREATE TABLE IF NOT EXISTS "payment_decisions" (
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "payment_id" text NOT NULL,
  "kind" text NOT NULL,
  "outcome_record_id" text,
  "decided_by" text NOT NULL,
  "decided_at" timestamp with time zone NOT NULL,
  CONSTRAINT "payment_decisions_workspace_id_payment_id_pk" PRIMARY KEY ("workspace_id", "payment_id"),
  CONSTRAINT "payment_decisions_kind_check" CHECK ("kind" in ('confirmed', 'linked', 'not_customer')),
  CONSTRAINT "payment_decisions_outcome_check" CHECK (("kind" = 'linked') = ("outcome_record_id" is not null))
);
