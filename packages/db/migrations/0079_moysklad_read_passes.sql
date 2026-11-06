-- MoySklad read store: repeated full passes, changes and deletions (Core #368).
-- A row not seen in a stable full pass is tombstoned (deleted_at), never dropped silently;
-- it is restored if a later pass sees it again.
-- Rollback: ALTER TABLE "moysklad_read_objects" DROP COLUMN IF EXISTS "deleted_at", DROP COLUMN IF EXISTS "last_seen_pass";
--           ALTER TABLE "moysklad_read_progress" DROP COLUMN IF EXISTS "pass", DROP COLUMN IF EXISTS "pass_stable",
--             DROP COLUMN IF EXISTS "last_completed_at", DROP COLUMN IF EXISTS "last_completed_count", DROP COLUMN IF EXISTS "last_tombstoned";
ALTER TABLE "moysklad_read_objects" ADD COLUMN IF NOT EXISTS "last_seen_pass" integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE "moysklad_read_objects" ADD COLUMN IF NOT EXISTS "deleted_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "moysklad_read_progress" ADD COLUMN IF NOT EXISTS "pass" integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE "moysklad_read_progress" ADD COLUMN IF NOT EXISTS "pass_stable" boolean NOT NULL DEFAULT true;
--> statement-breakpoint
ALTER TABLE "moysklad_read_progress" ADD COLUMN IF NOT EXISTS "last_completed_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "moysklad_read_progress" ADD COLUMN IF NOT EXISTS "last_completed_count" integer;
--> statement-breakpoint
ALTER TABLE "moysklad_read_progress" ADD COLUMN IF NOT EXISTS "last_tombstoned" integer;
