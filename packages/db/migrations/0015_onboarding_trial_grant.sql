CREATE TYPE "public"."workspace_onboarding_stage" AS ENUM('workspace_created', 'business_connection_connected', 'activated');
--> statement-breakpoint
CREATE TABLE "workspace_onboarding" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "grantee_user_id" text NOT NULL,
  "stage" "workspace_onboarding_stage" DEFAULT 'workspace_created' NOT NULL,
  "first_business_connection_id" text,
  "activated_connection_id" text,
  "activated_sync_job_id" text,
  "first_integration_activated_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspace_onboarding" ADD CONSTRAINT "workspace_onboarding_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "workspace_onboarding" ADD CONSTRAINT "workspace_onboarding_first_business_connection_id_connections_id_fk" FOREIGN KEY ("first_business_connection_id") REFERENCES "public"."connections"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "workspace_onboarding" ADD CONSTRAINT "workspace_onboarding_activated_connection_id_connections_id_fk" FOREIGN KEY ("activated_connection_id") REFERENCES "public"."connections"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "workspace_onboarding" ADD CONSTRAINT "workspace_onboarding_activated_sync_job_id_sync_jobs_id_fk" FOREIGN KEY ("activated_sync_job_id") REFERENCES "public"."sync_jobs"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "workspace_onboarding_grantee_idx" ON "workspace_onboarding" USING btree ("grantee_user_id");
--> statement-breakpoint
CREATE INDEX "workspace_onboarding_stage_idx" ON "workspace_onboarding" USING btree ("stage");
--> statement-breakpoint
CREATE TABLE "trial_grants" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "grantee_user_id" text NOT NULL,
  "trigger" text NOT NULL,
  "source_connection_id" text NOT NULL,
  "source_sync_job_id" text NOT NULL,
  "granted_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "trial_grants_trigger_check" CHECK ("trial_grants"."trigger" = 'FIRST_INTEGRATION_ACTIVATED'),
  CONSTRAINT "trial_grants_expiry_check" CHECK ("trial_grants"."expires_at" > "trial_grants"."granted_at")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "trial_grants_grantee_uq" ON "trial_grants" USING btree ("grantee_user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "trial_grants_workspace_uq" ON "trial_grants" USING btree ("workspace_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "trial_grants_source_sync_job_uq" ON "trial_grants" USING btree ("source_sync_job_id");
--> statement-breakpoint
CREATE INDEX "trial_grants_expires_idx" ON "trial_grants" USING btree ("expires_at");
--> statement-breakpoint
CREATE TRIGGER trial_grants_append_only
  BEFORE UPDATE OR DELETE ON "trial_grants"
  FOR EACH ROW EXECUTE FUNCTION aera_append_only();
--> statement-breakpoint

-- Existing tenants get onboarding state, but never a retroactive trial grant. The original active
-- owner becomes the immutable anti-abuse subject. If a business source already exists, onboarding
-- reflects that connection while still waiting for a post-0015 successful data sync to activate.
INSERT INTO "workspace_onboarding" (
  "workspace_id",
  "grantee_user_id",
  "stage",
  "first_business_connection_id",
  "created_at",
  "updated_at"
)
SELECT
  w."id",
  owner_membership."user_id",
  CASE WHEN first_business."id" IS NULL
    THEN 'workspace_created'::"workspace_onboarding_stage"
    ELSE 'business_connection_connected'::"workspace_onboarding_stage"
  END,
  first_business."id",
  w."created_at",
  now()
FROM "workspaces" w
JOIN LATERAL (
  SELECT wm."user_id"
  FROM "workspace_memberships" wm
  WHERE wm."workspace_id" = w."id"
    AND wm."role" = 'owner'
    AND wm."status" = 'active'
  ORDER BY coalesce(wm."joined_at", wm."created_at"), wm."id"
  LIMIT 1
) owner_membership ON true
LEFT JOIN LATERAL (
  SELECT c."id"
  FROM "connections" c
  WHERE c."workspace_id" = w."id"
    AND c."kind" = 'business'
  ORDER BY c."created_at", c."id"
  LIMIT 1
) first_business ON true
ON CONFLICT ("workspace_id") DO NOTHING;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION aera_ensure_workspace_onboarding() RETURNS trigger AS $$
BEGIN
  IF NEW."role" = 'owner' AND NEW."status" = 'active' THEN
    INSERT INTO "workspace_onboarding" (
      "workspace_id", "grantee_user_id", "stage", "created_at", "updated_at"
    ) VALUES (
      NEW."workspace_id", NEW."user_id", 'workspace_created', now(), now()
    )
    ON CONFLICT ("workspace_id") DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER workspace_membership_ensure_onboarding
  AFTER INSERT OR UPDATE OF "role", "status" ON "workspace_memberships"
  FOR EACH ROW EXECUTE FUNCTION aera_ensure_workspace_onboarding();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION aera_mark_business_connection_connected() RETURNS trigger AS $$
BEGIN
  IF NEW."kind" = 'business' THEN
    UPDATE "workspace_onboarding"
    SET
      "stage" = CASE
        WHEN "stage" = 'workspace_created' THEN 'business_connection_connected'::"workspace_onboarding_stage"
        ELSE "stage"
      END,
      "first_business_connection_id" = coalesce("first_business_connection_id", NEW."id"),
      "updated_at" = now()
    WHERE "workspace_id" = NEW."workspace_id"
      AND "stage" <> 'activated';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER connection_marks_onboarding
  AFTER INSERT ON "connections"
  FOR EACH ROW EXECUTE FUNCTION aera_mark_business_connection_connected();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION aera_activate_first_integration() RETURNS trigger AS $$
DECLARE
  activation_grantee text;
  activation_at timestamp with time zone;
  grant_id text;
  grant_inserted text;
BEGIN
  -- Only a newly completed business sync that actually fetched provider records can activate.
  IF NEW."state" NOT IN ('succeeded', 'partial') OR NEW."records_fetched" <= 0 THEN
    RETURN NEW;
  END IF;
  IF OLD."state" IN ('succeeded', 'partial') AND OLD."records_fetched" > 0 THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM "connections" c
    WHERE c."id" = NEW."connection_id"
      AND c."workspace_id" = NEW."workspace_id"
      AND c."kind" = 'business'
      AND c."status" <> 'disconnected'
  ) THEN
    RETURN NEW;
  END IF;

  activation_at := coalesce(NEW."finished_at", now());

  -- Exactly one sync wins the workspace activation transition even under concurrent completions.
  UPDATE "workspace_onboarding"
  SET
    "stage" = 'activated',
    "activated_connection_id" = NEW."connection_id",
    "activated_sync_job_id" = NEW."id",
    "first_integration_activated_at" = activation_at,
    "updated_at" = activation_at
  WHERE "workspace_id" = NEW."workspace_id"
    AND "stage" <> 'activated'
  RETURNING "grantee_user_id" INTO activation_grantee;

  IF activation_grantee IS NULL THEN
    RETURN NEW;
  END IF;

  grant_id := 'trial_' || md5(NEW."workspace_id" || ':' || activation_grantee || ':' || NEW."id");

  -- Unique grantee/workspace/job indexes make retry and multi-workspace abuse fail closed.
  INSERT INTO "trial_grants" (
    "id",
    "workspace_id",
    "grantee_user_id",
    "trigger",
    "source_connection_id",
    "source_sync_job_id",
    "granted_at",
    "expires_at"
  ) VALUES (
    grant_id,
    NEW."workspace_id",
    activation_grantee,
    'FIRST_INTEGRATION_ACTIVATED',
    NEW."connection_id",
    NEW."id",
    activation_at,
    activation_at + interval '7 days'
  )
  ON CONFLICT DO NOTHING
  RETURNING "id" INTO grant_inserted;

  INSERT INTO "audit_log" (
    "id", "workspace_id", "actor_id", "action", "target_type", "target_id", "at", "details"
  ) VALUES (
    'audit_' || md5('first_integration_activated:' || NEW."workspace_id" || ':' || NEW."id"),
    NEW."workspace_id",
    'system',
    'first_integration_activated',
    'workspace',
    NEW."workspace_id",
    activation_at,
    jsonb_build_object(
      'connectionId', NEW."connection_id",
      'syncJobId', NEW."id",
      'recordsFetched', NEW."records_fetched",
      'trialGrantCreated', grant_inserted IS NOT NULL
    )
  )
  ON CONFLICT ("id") DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER sync_job_activates_first_integration
  AFTER UPDATE OF "state", "records_fetched", "finished_at" ON "sync_jobs"
  FOR EACH ROW EXECUTE FUNCTION aera_activate_first_integration();
