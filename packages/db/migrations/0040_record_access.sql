-- Record access (Major 9): teams, permission sets and one set per member. Owners are never
-- limited; a member without a row keeps the role default. Evaluated on the server only.
CREATE TABLE IF NOT EXISTS "access_teams" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "name" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "access_teams" DROP CONSTRAINT IF EXISTS "access_teams_workspace_id_workspaces_id_fk";
--> statement-breakpoint
ALTER TABLE "access_teams" ADD CONSTRAINT "access_teams_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "access_teams_workspace_name_unique" ON "access_teams" USING btree ("workspace_id","name");
--> statement-breakpoint
ALTER TABLE "access_teams" DROP CONSTRAINT IF EXISTS "access_teams_workspace_id_unique";
--> statement-breakpoint
ALTER TABLE "access_teams" ADD CONSTRAINT "access_teams_workspace_id_unique" UNIQUE("workspace_id","id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "access_team_members" (
  "workspace_id" text NOT NULL,
  "team_id" text NOT NULL,
  "user_id" text NOT NULL,
  CONSTRAINT "access_team_members_team_id_user_id_pk" PRIMARY KEY("team_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "access_team_members" DROP CONSTRAINT IF EXISTS "access_team_members_workspace_id_workspaces_id_fk";
--> statement-breakpoint
ALTER TABLE "access_team_members" ADD CONSTRAINT "access_team_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Composite FK: a member row can only point at a team of its own workspace.
ALTER TABLE "access_team_members" DROP CONSTRAINT IF EXISTS "access_team_members_workspace_team_fk";
--> statement-breakpoint
ALTER TABLE "access_team_members" ADD CONSTRAINT "access_team_members_workspace_team_fk" FOREIGN KEY ("workspace_id","team_id") REFERENCES "public"."access_teams"("workspace_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "access_team_members_workspace_user_idx" ON "access_team_members" USING btree ("workspace_id","user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "access_permission_sets" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "name" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "grants" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "access_permission_sets" DROP CONSTRAINT IF EXISTS "access_permission_sets_workspace_id_workspaces_id_fk";
--> statement-breakpoint
ALTER TABLE "access_permission_sets" ADD CONSTRAINT "access_permission_sets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "access_permission_sets_workspace_name_unique" ON "access_permission_sets" USING btree ("workspace_id","name");
--> statement-breakpoint
ALTER TABLE "access_permission_sets" DROP CONSTRAINT IF EXISTS "access_permission_sets_workspace_id_unique";
--> statement-breakpoint
ALTER TABLE "access_permission_sets" ADD CONSTRAINT "access_permission_sets_workspace_id_unique" UNIQUE("workspace_id","id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "access_assignments" (
  "workspace_id" text NOT NULL,
  "user_id" text NOT NULL,
  "permission_set_id" text NOT NULL,
  "assigned_by" text NOT NULL,
  "assigned_at" timestamp with time zone NOT NULL,
  CONSTRAINT "access_assignments_workspace_id_user_id_pk" PRIMARY KEY("workspace_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "access_assignments" DROP CONSTRAINT IF EXISTS "access_assignments_workspace_id_workspaces_id_fk";
--> statement-breakpoint
ALTER TABLE "access_assignments" ADD CONSTRAINT "access_assignments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Composite FK: a set of another workspace can never be assigned.
ALTER TABLE "access_assignments" DROP CONSTRAINT IF EXISTS "access_assignments_workspace_set_fk";
--> statement-breakpoint
ALTER TABLE "access_assignments" ADD CONSTRAINT "access_assignments_workspace_set_fk" FOREIGN KEY ("workspace_id","permission_set_id") REFERENCES "public"."access_permission_sets"("workspace_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "access_assignments_set_idx" ON "access_assignments" USING btree ("permission_set_id");
