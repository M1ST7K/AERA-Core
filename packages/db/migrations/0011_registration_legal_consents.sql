CREATE TABLE IF NOT EXISTS "registration_legal_consents" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "email_hash" text NOT NULL,
  "terms_version" text NOT NULL,
  "privacy_version" text NOT NULL,
  "personal_data_consent_version" text NOT NULL,
  "marketing_accepted" boolean NOT NULL,
  "marketing_consent_version" text,
  "effective_date" text NOT NULL,
  "source" text NOT NULL,
  "client" text NOT NULL,
  "accepted_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "registration_legal_consents_user_time_idx"
  ON "registration_legal_consents" USING btree ("user_id", "accepted_at");
--> statement-breakpoint
ALTER TABLE "registration_legal_consents"
  ADD CONSTRAINT "registration_legal_consents_marketing_version_check"
  CHECK (("marketing_accepted" = true AND "marketing_consent_version" IS NOT NULL) OR ("marketing_accepted" = false AND "marketing_consent_version" IS NULL));
