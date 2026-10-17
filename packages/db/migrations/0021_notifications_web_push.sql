-- Cabinet notifications and Web Push. The feed keeps one row per user and event (dedup_key);
-- settings default to everything on; the VAPID private key is stored only as ciphertext.
CREATE TABLE "user_notifications" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "kind" text NOT NULL,
  "title" text NOT NULL,
  "body" text NOT NULL,
  "link" text,
  "dedup_key" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "read_at" timestamp with time zone,
  CONSTRAINT "user_notifications_kind_check" CHECK ("user_notifications"."kind" in ('digest', 'signal', 'data_problem', 'trial'))
);
--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "user_notifications_dedup_uq" ON "user_notifications" USING btree ("user_id", "dedup_key");
--> statement-breakpoint
CREATE INDEX "user_notifications_feed_idx" ON "user_notifications" USING btree ("user_id", "created_at");
--> statement-breakpoint
CREATE TABLE "user_notification_settings" (
  "user_id" text PRIMARY KEY NOT NULL,
  "digest" boolean DEFAULT true NOT NULL,
  "signals" boolean DEFAULT true NOT NULL,
  "data_problems" boolean DEFAULT true NOT NULL,
  "trial" boolean DEFAULT true NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_notification_settings" ADD CONSTRAINT "user_notification_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "web_push_subscriptions" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "endpoint" text NOT NULL,
  "p256dh" text NOT NULL,
  "auth" text NOT NULL,
  "user_agent" text,
  "created_at" timestamp with time zone NOT NULL,
  "last_success_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "web_push_subscriptions" ADD CONSTRAINT "web_push_subscriptions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "web_push_subscriptions_endpoint_uq" ON "web_push_subscriptions" USING btree ("endpoint");
--> statement-breakpoint
CREATE INDEX "web_push_subscriptions_user_idx" ON "web_push_subscriptions" USING btree ("user_id");
--> statement-breakpoint
CREATE TABLE "web_push_keys" (
  "id" text PRIMARY KEY NOT NULL,
  "public_key" text NOT NULL,
  "private_iv" text NOT NULL,
  "private_tag" text NOT NULL,
  "private_ciphertext" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL
);
