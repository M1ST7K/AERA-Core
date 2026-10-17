-- Account security preferences. Sign-in alert emails are on by default; a missing row means
-- the defaults, so existing accounts need no backfill.
CREATE TABLE "user_security_settings" (
  "user_id" text PRIMARY KEY NOT NULL,
  "login_alerts" boolean DEFAULT true NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_security_settings" ADD CONSTRAINT "user_security_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
