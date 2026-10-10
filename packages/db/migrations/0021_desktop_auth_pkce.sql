CREATE TABLE IF NOT EXISTS "desktop_authorization_codes" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "code_hash" text NOT NULL UNIQUE,
  "code_challenge" text NOT NULL,
  "redirect_uri" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "desktop_authorization_codes_user_idx"
  ON "desktop_authorization_codes" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "desktop_authorization_codes_expiry_idx"
  ON "desktop_authorization_codes" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "desktop_authorization_codes_open_idx"
  ON "desktop_authorization_codes" USING btree ("expires_at") WHERE "used_at" IS NULL;
