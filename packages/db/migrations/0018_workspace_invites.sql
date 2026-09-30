CREATE TABLE "workspace_invites" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "email" text NOT NULL,
  "role" "workspace_role" NOT NULL,
  "token_hash" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "accepted_at" timestamp with time zone,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "workspace_invites_role_valid" CHECK ("workspace_invites"."role" in ('admin', 'member')),
  CONSTRAINT "workspace_invites_email_normalized" CHECK ("workspace_invites"."email" = lower(trim("workspace_invites"."email"))),
  CONSTRAINT "workspace_invites_interval_valid" CHECK ("workspace_invites"."expires_at" > "workspace_invites"."created_at")
);
--> statement-breakpoint
ALTER TABLE "workspace_invites"
ADD CONSTRAINT "workspace_invites_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_invites_token_hash_unique"
ON "workspace_invites" USING btree ("token_hash");
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_invites_workspace_pending_email_unique"
ON "workspace_invites" USING btree ("workspace_id", "email")
WHERE "accepted_at" is null;
--> statement-breakpoint
CREATE INDEX "workspace_invites_workspace_created_idx"
ON "workspace_invites" USING btree ("workspace_id", "created_at");
--> statement-breakpoint
CREATE INDEX "workspace_invites_expires_idx"
ON "workspace_invites" USING btree ("expires_at");
