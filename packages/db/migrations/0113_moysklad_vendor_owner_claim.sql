-- Atomic one-time Vendor admin user-context tickets and resumable AERA owner claims.
-- Existing unclaimed installations remain unchanged; no grant is implicitly activated.
ALTER TABLE "moysklad_vendor_installations"
  ADD COLUMN IF NOT EXISTS "claim_expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "moysklad_vendor_installations"
  DROP CONSTRAINT IF EXISTS "moysklad_vendor_installations_phase";
--> statement-breakpoint
ALTER TABLE "moysklad_vendor_installations"
  ADD CONSTRAINT "moysklad_vendor_installations_phase"
  CHECK ("phase" IN ('PENDING_OWNER_CLAIM','CLAIMING','ACTIVE','SUSPENDED','UNINSTALLED'));
--> statement-breakpoint
ALTER TABLE "moysklad_vendor_installations"
  DROP CONSTRAINT IF EXISTS "moysklad_vendor_installations_tenant";
--> statement-breakpoint
ALTER TABLE "moysklad_vendor_installations"
  ADD CONSTRAINT "moysklad_vendor_installations_tenant" CHECK (
    ("phase" = 'ACTIVE' AND "workspace_id" IS NOT NULL AND "connection_id" IS NOT NULL
      AND "token_ciphertext" IS NOT NULL AND "claim_expires_at" IS NULL)
    OR ("phase" = 'CLAIMING' AND "workspace_id" IS NOT NULL AND "connection_id" IS NULL
      AND "token_ciphertext" IS NOT NULL AND "claim_expires_at" IS NOT NULL)
    OR ("phase" = 'PENDING_OWNER_CLAIM' AND "workspace_id" IS NULL AND "connection_id" IS NULL
      AND "token_ciphertext" IS NOT NULL AND "claim_expires_at" IS NULL)
    OR ("phase" IN ('SUSPENDED','UNINSTALLED') AND "workspace_id" IS NULL
      AND "connection_id" IS NULL AND "token_ciphertext" IS NULL AND "claim_expires_at" IS NULL)
  );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "moysklad_vendor_claim_tickets" (
  "ticket_hash" text PRIMARY KEY NOT NULL,
  "app_id" text NOT NULL,
  "account_id" text NOT NULL,
  "user_uid_hash" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  CONSTRAINT "moysklad_vendor_claim_tickets_identity" FOREIGN KEY ("app_id","account_id")
    REFERENCES "moysklad_vendor_installations"("app_id","account_id") ON DELETE CASCADE,
  CONSTRAINT "moysklad_vendor_ticket_hash_format" CHECK ("ticket_hash" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "moysklad_vendor_ticket_user_hash_format" CHECK ("user_uid_hash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moysklad_vendor_claim_tickets_expiry"
  ON "moysklad_vendor_claim_tickets" ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moysklad_vendor_claim_tickets_account"
  ON "moysklad_vendor_claim_tickets" ("app_id","account_id");
