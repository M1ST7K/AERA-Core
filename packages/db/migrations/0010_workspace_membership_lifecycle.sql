CREATE TYPE "public"."workspace_membership_status" AS ENUM('invited', 'active', 'suspended');
--> statement-breakpoint
ALTER TABLE "workspace_memberships" ADD COLUMN "id" text;
--> statement-breakpoint
ALTER TABLE "workspace_memberships" ADD COLUMN "status" "workspace_membership_status" DEFAULT 'active' NOT NULL;
--> statement-breakpoint
ALTER TABLE "workspace_memberships" ADD COLUMN "invited_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "workspace_memberships" ADD COLUMN "joined_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "workspace_memberships"
SET
  "id" = 'mem_' || md5("workspace_id" || ':' || "user_id"),
  "joined_at" = COALESCE("joined_at", "created_at")
WHERE "id" IS NULL;
--> statement-breakpoint
ALTER TABLE "workspace_memberships" ALTER COLUMN "id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "workspace_memberships" DROP CONSTRAINT "workspace_memberships_workspace_id_user_id_pk";
--> statement-breakpoint
ALTER TABLE "workspace_memberships" ADD CONSTRAINT "workspace_memberships_pkey" PRIMARY KEY("id");
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_memberships_workspace_user_unique"
ON "workspace_memberships" USING btree ("workspace_id","user_id");
--> statement-breakpoint
CREATE INDEX "workspace_memberships_workspace_status_idx"
ON "workspace_memberships" USING btree ("workspace_id","status");
