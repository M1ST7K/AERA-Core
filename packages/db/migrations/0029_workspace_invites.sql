-- Email invitations for people who do not have an AERA account yet. Only the SHA-256 of the
-- link token is stored. A pending invite holds a seat until it is accepted, revoked or expires.
CREATE TABLE IF NOT EXISTS "workspace_invites" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "email" text NOT NULL,
  "role" "workspace_role" NOT NULL,
  "token_hash" text NOT NULL,
  "invited_by" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "accepted_at" timestamp with time zone,
  "accepted_by" text,
  "revoked_at" timestamp with time zone,
  CONSTRAINT "workspace_invites_role_check" CHECK ("workspace_invites"."role" <> 'owner')
);
--> statement-breakpoint
ALTER TABLE "workspace_invites" DROP CONSTRAINT IF EXISTS "workspace_invites_workspace_id_workspaces_id_fk";
--> statement-breakpoint
ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workspace_invites_token_hash_unique" ON "workspace_invites" USING btree ("token_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_invites_workspace_idx" ON "workspace_invites" USING btree ("workspace_id");
