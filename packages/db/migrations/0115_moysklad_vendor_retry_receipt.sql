-- Preserve acknowledged Vendor replies for exact signed retries. The official
-- X_Lognex_RequestId is stable across delivery retries (up to 24h).
-- Null legacy rows do not qualify for replay: they fail closed.
ALTER TABLE "moysklad_vendor_requests"
  ADD COLUMN IF NOT EXISTS "request_fingerprint" text;
--> statement-breakpoint
ALTER TABLE "moysklad_vendor_requests"
  ADD COLUMN IF NOT EXISTS "response_status" text;
--> statement-breakpoint
ALTER TABLE "moysklad_vendor_requests"
  DROP CONSTRAINT IF EXISTS "moysklad_vendor_request_receipt_format";
--> statement-breakpoint
ALTER TABLE "moysklad_vendor_requests"
  ADD CONSTRAINT "moysklad_vendor_request_receipt_format" CHECK (
    ("request_fingerprint" IS NULL AND "response_status" IS NULL)
    OR ("request_fingerprint" ~ '^[a-f0-9]{64}$' AND
      "response_status" IN ('SettingsRequired','Activated','Suspended','Uninstalled'))
  );
