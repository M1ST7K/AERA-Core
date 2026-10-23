
CREATE TABLE "oauth_state_consumptions" (
	"workspace_id" text NOT NULL,
	"nonce_hash" text NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "oauth_state_consumptions_workspace_id_nonce_hash_pk" PRIMARY KEY("workspace_id","nonce_hash")
);
--> statement-breakpoint
ALTER TABLE "oauth_state_consumptions" ADD CONSTRAINT "oauth_state_consumptions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_state_consumptions" ADD CONSTRAINT "oauth_state_consumptions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "oauth_state_consumptions_expiry_idx" ON "oauth_state_consumptions" USING btree ("workspace_id","expires_at");
