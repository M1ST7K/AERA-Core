-- Credential data is identity-scoped, not tenant-scoped business data.
CREATE TABLE "quick_access_devices" (
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "device_hash" text NOT NULL,
  "pin_hash" text NOT NULL,
  "failed_attempts" integer NOT NULL DEFAULT 0,
  "created_at" timestamptz NOT NULL,
  "updated_at" timestamptz NOT NULL,
  "revoked_at" timestamptz,
  CONSTRAINT "quick_access_devices_pkey" PRIMARY KEY ("user_id","device_hash"),
  CONSTRAINT "quick_access_failed_attempts_range" CHECK ("failed_attempts" >= 0 AND "failed_attempts" <= 5)
);
--> statement-breakpoint
CREATE TABLE "quick_access_session_locks" (
  "session_id" text PRIMARY KEY REFERENCES "auth_sessions"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "device_hash" text NOT NULL,
  "active_at" timestamptz NOT NULL,
  "locked_at" timestamptz,
  "password_verified_at" timestamptz
);
--> statement-breakpoint
CREATE TABLE "user_passkeys" (
  "id" text PRIMARY KEY,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "public_key" text NOT NULL,
  "counter" bigint NOT NULL DEFAULT 0,
  "transports" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "name" text NOT NULL,
  "created_at" timestamptz NOT NULL,
  "last_used_at" timestamptz,
  "revoked_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX "user_passkeys_user_idx" ON "user_passkeys" ("user_id");
--> statement-breakpoint
CREATE TABLE "passkey_challenges" (
  "id" text PRIMARY KEY,
  "challenge" text NOT NULL,
  "kind" text NOT NULL,
  "user_id" text REFERENCES "users"("id") ON DELETE CASCADE,
  "session_id" text REFERENCES "auth_sessions"("id") ON DELETE CASCADE,
  "created_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "consumed_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX "passkey_challenges_expiry_idx" ON "passkey_challenges" ("expires_at");
