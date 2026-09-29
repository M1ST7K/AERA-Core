CREATE TYPE "public"."trial_grant_source" AS ENUM('FIRST_INTEGRATION_ACTIVATED');
--> statement-breakpoint
CREATE TABLE "trial_grants" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "started_at" timestamp with time zone NOT NULL,
  "ends_at" timestamp with time zone NOT NULL,
  "ended_at" timestamp with time zone,
  "source" "trial_grant_source" NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "trial_grants"
ADD CONSTRAINT "trial_grants_user_id_users_id_fk"
FOREIGN KEY ("user_id") REFERENCES "public"."users"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "trial_grants"
ADD CONSTRAINT "trial_grants_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "trial_grants_user_unique" ON "trial_grants" USING btree ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "trial_grants_workspace_unique" ON "trial_grants" USING btree ("workspace_id");
--> statement-breakpoint
CREATE INDEX "trial_grants_ends_idx" ON "trial_grants" USING btree ("ends_at");
