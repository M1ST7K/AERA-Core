ALTER TABLE "users" ADD COLUMN "locale" text DEFAULT 'ru-RU' NOT NULL;
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "timezone" text DEFAULT 'Europe/Moscow' NOT NULL;
--> statement-breakpoint

CREATE TABLE "email_change_requests" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "email" text NOT NULL,
  "token_hash" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "used_at" timestamp with time zone,
  CONSTRAINT "email_change_requests_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "email_change_requests"
ADD CONSTRAINT "email_change_requests_user_id_users_id_fk"
FOREIGN KEY ("user_id") REFERENCES "public"."users"("id")
ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "email_change_requests_user_idx"
ON "email_change_requests" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "email_change_requests_expiry_idx"
ON "email_change_requests" USING btree ("expires_at");
--> statement-breakpoint

CREATE TABLE "workspace_invites" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "email" text NOT NULL,
  "role" "workspace_role" NOT NULL,
  "token_hash" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "accepted_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "workspace_invites_token_hash_unique" UNIQUE("token_hash"),
  CONSTRAINT "workspace_invites_role_valid" CHECK ("workspace_invites"."role" in ('admin', 'member'))
);
--> statement-breakpoint
ALTER TABLE "workspace_invites"
ADD CONSTRAINT "workspace_invites_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_invites_open_email_unique"
ON "workspace_invites" USING btree ("workspace_id", "email")
WHERE "accepted_at" is null and "revoked_at" is null;
--> statement-breakpoint
CREATE INDEX "workspace_invites_workspace_idx"
ON "workspace_invites" USING btree ("workspace_id", "created_at");
--> statement-breakpoint
CREATE INDEX "workspace_invites_expiry_idx"
ON "workspace_invites" USING btree ("expires_at");
