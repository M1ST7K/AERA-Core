-- Durable vendor status acknowledgment: only a successfully synced and still-owned
-- source may be marked Activated in the official MoySklad Vendor API.
-- Null columns mean the provider has NOT acknowledged activation.
ALTER TABLE "moysklad_vendor_installations"
  ADD COLUMN IF NOT EXISTS "activation_ack_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "moysklad_vendor_installations"
  ADD COLUMN IF NOT EXISTS "activation_attempt_at" timestamp with time zone;
