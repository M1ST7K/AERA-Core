-- Bitrix24 REST-only mass-market app install journal. This is NOT a tenant
-- authorization: no workspace_id, no source or customer-connection status.
CREATE TABLE IF NOT EXISTS "bitrix24_app_installations" (
  "member_id" text PRIMARY KEY NOT NULL,
  "portal" text NOT NULL,
  "application_token_digest" text NOT NULL,
  "installer_grant_ciphertext" text,
  "system_grant_ciphertext" text,
  "installer_event_at" timestamp with time zone,
  "system_event_at" timestamp with time zone,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "bitrix24_app_token_digest_format"
    CHECK ("application_token_digest" ~ '^[a-f0-9]{64}$')
);
