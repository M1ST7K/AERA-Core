-- The Free plan (0 RUB, 2 seats, 15 AI credits once, no external sources, 1 000 contacts and
-- companies, 100 open deals, 1 pipeline) is separate from the 7×24h registration trial. A
-- workspace continues on Free after an unpaid trial only while a newer price list is on sale.
-- One Free workspace per verified owner email: the row keys on a hash of the normalised email and
-- outlives the user and the workspace, so deleting and re-registering does not grant Free again.
CREATE TABLE IF NOT EXISTS "free_plan_grants" (
  "email_key" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "granted_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "free_plan_grants_user_uq" ON "free_plan_grants" USING btree ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "free_plan_grants_workspace_uq" ON "free_plan_grants" USING btree ("workspace_id");
