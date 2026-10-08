CREATE TABLE "phone_verification_state" (
  "user_id" text PRIMARY KEY NOT NULL,
  "phone_number" text NOT NULL,
  "verified_at" timestamp with time zone,
  "request_id" text,
  "challenge_created_at" timestamp with time zone,
  "expires_at" timestamp with time zone,
  "registration_terms_version" text,
  "registration_privacy_policy_version" text,
  "registration_legal_accepted_at" timestamp with time zone,
  CONSTRAINT "phone_verification_state_user_id_users_id_fk"
    FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX "phone_verification_state_phone_uq"
  ON "phone_verification_state" USING btree ("phone_number")
  WHERE "verified_at" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "phone_verification_state_request_uq"
  ON "phone_verification_state" USING btree ("request_id");
