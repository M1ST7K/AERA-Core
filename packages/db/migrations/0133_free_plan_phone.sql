-- The Free plan needs a verified owner phone: one Free per phone and per email. Only a SHA-256 of
-- the normalised E.164 number is stored, never the number. A phone is verified through the AERA
-- Telegram bot: Telegram shares the number of the very account that is linked to the AERA user.
CREATE TABLE IF NOT EXISTS "owner_phone_verifications" (
  "user_id" text PRIMARY KEY NOT NULL,
  "phone_key" text NOT NULL,
  "telegram_user_id" text NOT NULL,
  "verified_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "owner_phone_verifications_phone_idx" ON "owner_phone_verifications" USING btree ("phone_key");
--> statement-breakpoint
ALTER TABLE "free_plan_grants" ADD COLUMN IF NOT EXISTS "phone_key" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "free_plan_grants_phone_uq" ON "free_plan_grants" USING btree ("phone_key") WHERE "phone_key" is not null;
