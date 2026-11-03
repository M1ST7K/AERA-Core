-- Calendar trial granted at successful registration: one immutable 7×24h UTC window per user.
-- Rollback:
--   DROP TRIGGER IF EXISTS registration_trials_immutable ON "registration_trials";
--   DROP FUNCTION IF EXISTS aera_registration_trial_guard();
--   DROP TRIGGER IF EXISTS subscriptions_trial_window_immutable ON "subscriptions";
--   DROP FUNCTION IF EXISTS aera_subscription_trial_window_guard();
--   DROP TABLE IF EXISTS "registration_trials";
CREATE TABLE "registration_trials" (
  "user_id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "trial_started_at" timestamp with time zone NOT NULL,
  "trial_ends_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "registration_trials_window_check" CHECK ("trial_ends_at" = "trial_started_at" + interval '168 hours')
);
--> statement-breakpoint
ALTER TABLE "registration_trials" ADD CONSTRAINT "registration_trials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "registration_trials_workspace_uq" ON "registration_trials" USING btree ("workspace_id");
--> statement-breakpoint
CREATE INDEX "registration_trials_ends_idx" ON "registration_trials" USING btree ("trial_ends_at");
--> statement-breakpoint

CREATE OR REPLACE FUNCTION aera_registration_trial_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'registration_trials are immutable';
  END IF;
  IF OLD."user_id" IS DISTINCT FROM NEW."user_id"
    OR OLD."workspace_id" IS DISTINCT FROM NEW."workspace_id"
    OR OLD."trial_started_at" IS DISTINCT FROM NEW."trial_started_at"
    OR OLD."trial_ends_at" IS DISTINCT FROM NEW."trial_ends_at" THEN
    RAISE EXCEPTION 'registration_trials are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER registration_trials_immutable
  BEFORE UPDATE OR DELETE ON "registration_trials"
  FOR EACH ROW EXECUTE FUNCTION aera_registration_trial_guard();
--> statement-breakpoint

-- Once a subscription trial window is written (registration grant), logout/CRM reconnect cannot
-- move it. NULL → set is allowed so the first grant can land; later writes are rejected.
CREATE OR REPLACE FUNCTION aera_subscription_trial_window_guard() RETURNS trigger AS $$
BEGIN
  IF OLD."trial_start" IS NOT NULL AND NEW."trial_start" IS DISTINCT FROM OLD."trial_start" THEN
    RAISE EXCEPTION 'subscription trial_start is immutable';
  END IF;
  IF OLD."trial_end" IS NOT NULL AND NEW."trial_end" IS DISTINCT FROM OLD."trial_end" THEN
    RAISE EXCEPTION 'subscription trial_end is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER subscriptions_trial_window_immutable
  BEFORE UPDATE ON "subscriptions"
  FOR EACH ROW EXECUTE FUNCTION aera_subscription_trial_window_guard();
