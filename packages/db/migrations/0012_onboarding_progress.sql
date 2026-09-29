CREATE TYPE "public"."onboarding_step" AS ENUM(
  'WORKSPACE_CREATED',
  'CRM_SELECTED',
  'CRM_CONNECTED',
  'MAPPING_REQUIRED',
  'MAPPING_COMPLETED',
  'SYNCING',
  'READY'
);
--> statement-breakpoint
CREATE TABLE "onboarding_progress" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "current_step" "onboarding_step" DEFAULT 'WORKSPACE_CREATED' NOT NULL,
  "selected_provider" text,
  "connection_completed" boolean DEFAULT false NOT NULL,
  "mapping_completed" boolean DEFAULT false NOT NULL,
  "statuses_completed" boolean DEFAULT false NOT NULL,
  "initial_sync_completed" boolean DEFAULT false NOT NULL,
  "completed_at" timestamp with time zone,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "onboarding_progress"
ADD CONSTRAINT "onboarding_progress_workspace_id_workspaces_id_fk"
FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
INSERT INTO "onboarding_progress" ("workspace_id", "current_step", "updated_at")
SELECT "id", 'WORKSPACE_CREATED', now()
FROM "workspaces"
ON CONFLICT ("workspace_id") DO NOTHING;
