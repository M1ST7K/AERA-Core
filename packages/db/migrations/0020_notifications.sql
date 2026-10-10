CREATE TYPE "public"."notification_type" AS ENUM('TRIAL_ENDING', 'PAYMENT_FAILED', 'SUBSCRIPTION_EXPIRED', 'CRM_DISCONNECTED', 'CRM_AUTH_REQUIRED', 'SYNC_FAILED', 'INVITATION', 'SECURITY_ALERT');
--> statement-breakpoint
CREATE TYPE "public"."notification_severity" AS ENUM('INFO', 'WARNING', 'CRITICAL');
--> statement-breakpoint
CREATE TYPE "public"."notification_email_state" AS ENUM('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'SKIPPED');
--> statement-breakpoint
CREATE TABLE "notifications" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "workspace_id" text,
  "type" "notification_type" NOT NULL,
  "severity" "notification_severity" NOT NULL,
  "title" text NOT NULL,
  "body" text NOT NULL,
  "action_url" text,
  "dedupe_key" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "in_app_visible" boolean DEFAULT true NOT NULL,
  "read_at" timestamp with time zone,
  "email_state" "notification_email_state" DEFAULT 'PENDING' NOT NULL,
  "email_attempts" integer DEFAULT 0 NOT NULL,
  "email_last_error" text,
  "email_next_attempt_at" timestamp with time zone,
  "email_sent_at" timestamp with time zone,
  "email_lease_owner" text,
  "email_lease_until" timestamp with time zone,
  CONSTRAINT "notifications_email_attempts_non_negative" CHECK ("notifications"."email_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "notification_preferences" (
  "user_id" text NOT NULL,
  "type" "notification_type" NOT NULL,
  "email_enabled" boolean DEFAULT true NOT NULL,
  "in_app_enabled" boolean DEFAULT true NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "notification_preferences_user_id_type_pk" PRIMARY KEY("user_id","type"),
  CONSTRAINT "notification_preferences_security_mandatory" CHECK ("notification_preferences"."type" <> 'SECURITY_ALERT' or ("notification_preferences"."email_enabled" = true and "notification_preferences"."in_app_enabled" = true))
);
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_user_dedupe_unique" ON "notifications" USING btree ("user_id","dedupe_key");
--> statement-breakpoint
CREATE INDEX "notifications_user_created_idx" ON "notifications" USING btree ("user_id","created_at");
--> statement-breakpoint
CREATE INDEX "notifications_user_unread_idx" ON "notifications" USING btree ("user_id","read_at");
--> statement-breakpoint
CREATE INDEX "notifications_email_due_idx" ON "notifications" USING btree ("email_state","email_next_attempt_at");
--> statement-breakpoint
CREATE INDEX "notifications_workspace_idx" ON "notifications" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX "notification_preferences_user_idx" ON "notification_preferences" USING btree ("user_id");
