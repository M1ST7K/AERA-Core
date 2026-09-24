ALTER TABLE "workspace_memberships" DROP CONSTRAINT "workspace_memberships_user_id_users_id_fk";
--> statement-breakpoint
CREATE INDEX "workspace_memberships_user_idx" ON "workspace_memberships" USING btree ("user_id");