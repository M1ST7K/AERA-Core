CREATE TABLE "telegram_accounts" (
  "telegram_user_id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "user_id" text NOT NULL,
  "username" text,
  "first_name" text,
  "last_name" text,
  "notifications_enabled" boolean DEFAULT true NOT NULL,
  "digest_enabled" boolean DEFAULT true NOT NULL,
  "critical_alerts_enabled" boolean DEFAULT true NOT NULL,
  "is_platform_admin" boolean DEFAULT false NOT NULL,
  "last_alert_fingerprint" text,
  "last_digest_date" text,
  "linked_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "telegram_accounts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "telegram_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_accounts_user_uq" ON "telegram_accounts" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "telegram_accounts_workspace_idx" ON "telegram_accounts" USING btree ("workspace_id");
--> statement-breakpoint
CREATE TABLE "telegram_support_tickets" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "telegram_user_id" text NOT NULL,
  "user_id" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "subject" text NOT NULL,
  "message" text NOT NULL,
  "admin_reply" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "resolved_at" timestamp with time zone,
  CONSTRAINT "telegram_support_tickets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "telegram_support_tickets_telegram_user_id_telegram_accounts_telegram_user_id_fk" FOREIGN KEY ("telegram_user_id") REFERENCES "public"."telegram_accounts"("telegram_user_id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "telegram_support_tickets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX "telegram_support_workspace_status_idx" ON "telegram_support_tickets" USING btree ("workspace_id","status","created_at");
--> statement-breakpoint
CREATE INDEX "telegram_support_user_idx" ON "telegram_support_tickets" USING btree ("telegram_user_id","created_at");
