-- Vendor ingress is global until the AERA owner separately claims the installation.
-- No client token may be copied into a workspace merely because MoySklad signed a callback.
-- The only stored credential is a domain-separated AES-256-GCM envelope.
-- Rollback (only after all Vendor grants are revoked):
-- DROP TABLE moysklad_vendor_installations, moysklad_vendor_requests, moysklad_vendor_jti;
CREATE TABLE IF NOT EXISTS "moysklad_vendor_jti" (
  "jti" text PRIMARY KEY NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "moysklad_vendor_jti_length" CHECK (length("jti") BETWEEN 1 AND 128)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moysklad_vendor_jti_expiry" ON "moysklad_vendor_jti" ("expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "moysklad_vendor_requests" (
  "request_id" text PRIMARY KEY NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "moysklad_vendor_request_id_length" CHECK (length("request_id") BETWEEN 8 AND 128)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moysklad_vendor_requests_expiry" ON "moysklad_vendor_requests" ("expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "moysklad_vendor_installations" (
  "app_id" text NOT NULL,
  "account_id" text NOT NULL,
  "phase" text NOT NULL,
  "workspace_id" text REFERENCES "workspaces"("id") ON DELETE SET NULL,
  "connection_id" text REFERENCES "connections"("id") ON DELETE SET NULL,
  "token_ciphertext" text,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "moysklad_vendor_installations_pk" PRIMARY KEY ("app_id", "account_id"),
  CONSTRAINT "moysklad_vendor_installations_phase" CHECK ("phase" IN ('PENDING_OWNER_CLAIM', 'ACTIVE', 'SUSPENDED', 'UNINSTALLED')),
  CONSTRAINT "moysklad_vendor_installations_tenant" CHECK (
    ("phase" = 'ACTIVE' AND "workspace_id" IS NOT NULL AND "connection_id" IS NOT NULL AND "token_ciphertext" IS NOT NULL)
    OR ("phase" = 'PENDING_OWNER_CLAIM' AND "workspace_id" IS NULL AND "connection_id" IS NULL AND "token_ciphertext" IS NOT NULL)
    OR ("phase" IN ('SUSPENDED', 'UNINSTALLED') AND "workspace_id" IS NULL AND "connection_id" IS NULL AND "token_ciphertext" IS NULL)
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "moysklad_vendor_connection_unique" ON "moysklad_vendor_installations" ("connection_id") WHERE "connection_id" IS NOT NULL;
