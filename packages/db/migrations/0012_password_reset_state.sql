CREATE TABLE "password_reset_state" (
  "user_id" text PRIMARY KEY NOT NULL,
  "token_hash" text NOT NULL,
  "challenge_created_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "password_reset_state_user_id_users_id_fk"
    FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX "password_reset_state_token_uq"
  ON "password_reset_state" USING btree ("token_hash");
