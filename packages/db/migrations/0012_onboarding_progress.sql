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
INSERT INTO "onboarding_progress" (
  "workspace_id",
  "current_step",
  "selected_provider",
  "connection_completed",
  "mapping_completed",
  "statuses_completed",
  "initial_sync_completed",
  "completed_at",
  "updated_at"
)
SELECT
  w."id",
  CASE
    WHEN EXISTS (
      SELECT 1
      FROM "sync_jobs" sj
      JOIN "connections" c ON c."id" = sj."connection_id"
      WHERE sj."workspace_id" = w."id"
        AND c."workspace_id" = w."id"
        AND c."kind" = 'business'
        AND sj."kind" = 'initial'
        AND sj."state" = 'succeeded'
    ) THEN 'READY'::"onboarding_step"
    WHEN EXISTS (
      SELECT 1
      FROM "mapping_profiles" mp
      JOIN "connections" c ON c."id" = mp."connection_id"
      WHERE mp."workspace_id" = w."id"
        AND c."workspace_id" = w."id"
        AND c."kind" = 'business'
    ) THEN 'MAPPING_COMPLETED'::"onboarding_step"
    WHEN EXISTS (
      SELECT 1 FROM "connections" c
      WHERE c."workspace_id" = w."id"
        AND c."kind" = 'business'
    ) THEN 'MAPPING_REQUIRED'::"onboarding_step"
    ELSE 'WORKSPACE_CREATED'::"onboarding_step"
  END,
  (
    SELECT c."provider_key"
    FROM "connections" c
    WHERE c."workspace_id" = w."id"
      AND c."kind" = 'business'
    ORDER BY c."position", c."created_at"
    LIMIT 1
  ),
  EXISTS (
    SELECT 1 FROM "connections" c
    WHERE c."workspace_id" = w."id" AND c."kind" = 'business'
  ),
  EXISTS (
    SELECT 1
    FROM "mapping_profiles" mp
    JOIN "connections" c ON c."id" = mp."connection_id"
    WHERE mp."workspace_id" = w."id"
      AND c."workspace_id" = w."id"
      AND c."kind" = 'business'
  ),
  EXISTS (
    SELECT 1
    FROM "mapping_profiles" mp
    JOIN "connections" c ON c."id" = mp."connection_id"
    WHERE mp."workspace_id" = w."id"
      AND c."workspace_id" = w."id"
      AND c."kind" = 'business'
  ),
  EXISTS (
    SELECT 1 FROM "sync_jobs" sj
    WHERE sj."workspace_id" = w."id"
      AND sj."kind" = 'initial'
      AND sj."state" = 'succeeded'
  ),
  (
    SELECT max(sj."finished_at")
    FROM "sync_jobs" sj
    JOIN "connections" c ON c."id" = sj."connection_id"
    WHERE sj."workspace_id" = w."id"
      AND c."workspace_id" = w."id"
      AND c."kind" = 'business'
      AND sj."kind" = 'initial'
      AND sj."state" = 'succeeded'
  ),
  now()
FROM "workspaces" w
ON CONFLICT ("workspace_id") DO NOTHING;
