CREATE TABLE "email_verification_state" (
  "user_id" text PRIMARY KEY NOT NULL,
  "verified_at" timestamp with time zone,
  "token_hash" text,
  "challenge_created_at" timestamp with time zone,
  "expires_at" timestamp with time zone,
  CONSTRAINT "email_verification_state_user_id_users_id_fk"
    FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX "email_verification_state_token_uq"
  ON "email_verification_state" USING btree ("token_hash");
--> statement-breakpoint
-- Existing accounts pre-date verification. Preserve access while requiring verification for every
-- account created after this migration.
INSERT INTO "email_verification_state" ("user_id", "verified_at")
SELECT "id", "created_at" FROM "users"
ON CONFLICT ("user_id") DO NOTHING;
