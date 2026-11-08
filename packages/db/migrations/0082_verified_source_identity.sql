-- Provider-agnostic verified account/dataset identity for native and shared-host sources.
-- NULL means "unverified", not "same"; never derive identity from a display name/secret.
-- Disconnected history is intentionally excluded from active uniqueness.
ALTER TABLE "connections" ADD COLUMN IF NOT EXISTS "source_identity" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "connections_active_verified_identity_uq"
  ON "connections" ("workspace_id", "source_identity")
  WHERE "source_identity" IS NOT NULL AND "status" <> 'disconnected';
