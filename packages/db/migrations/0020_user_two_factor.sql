-- Two-factor sign-in with an authenticator app (TOTP). The secret is AES-256-GCM ciphertext
-- bound to the user id; recovery codes are SHA-256 hashes. enabled_at is null while enrolment
-- waits for the first valid code.
CREATE TABLE "user_two_factor" (
  "user_id" text PRIMARY KEY NOT NULL,
  "secret_iv" text NOT NULL,
  "secret_tag" text NOT NULL,
  "secret_ciphertext" text NOT NULL,
  "enabled_at" timestamp with time zone,
  "last_used_step" integer,
  "recovery_code_hashes" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "user_two_factor_step_check" CHECK ("user_two_factor"."last_used_step" is null or "user_two_factor"."last_used_step" >= 0)
);
--> statement-breakpoint
ALTER TABLE "user_two_factor" ADD CONSTRAINT "user_two_factor_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
