-- Regular reports on a saved slice. Two new tables only: old code never reads them, so the
-- migration is safe during a rolling deploy. Rollback: DROP TABLE "report_deliveries";
-- DROP TABLE "report_subscriptions"; (no other table references them).
CREATE TABLE IF NOT EXISTS "report_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"name" text NOT NULL,
	"slice_type" text NOT NULL,
	"slice_id" text NOT NULL,
	"frequency" text NOT NULL,
	"local_time" text NOT NULL,
	"timezone" text NOT NULL,
	"weekday" integer,
	"day_of_month" integer,
	"delivery_channel" text NOT NULL,
	"recipient_user_id" text NOT NULL,
	"enabled" boolean NOT NULL,
	"status" text NOT NULL,
	"invalid_reason" text,
	"next_run_at" timestamp with time zone,
	"last_scheduled_slot" timestamp with time zone,
	"last_successful_delivery_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "report_subscriptions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "report_subscriptions_slice_type" CHECK ("slice_type" in ('analytics_view', 'saved_dataset', 'native_saved_view')),
	CONSTRAINT "report_subscriptions_frequency" CHECK ("frequency" in ('daily', 'weekly', 'monthly')),
	CONSTRAINT "report_subscriptions_status" CHECK ("status" in ('active', 'invalid'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "report_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"subscription_id" text NOT NULL,
	"slot" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"provider_message_id" text,
	"error_code" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "report_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "report_deliveries_subscription_id_report_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."report_subscriptions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "report_deliveries_status" CHECK ("status" in ('pending', 'claimed', 'sending', 'sent', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "report_subscriptions_workspace_idx" ON "report_subscriptions" USING btree ("workspace_id","owner_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "report_subscriptions_due_idx" ON "report_subscriptions" USING btree ("next_run_at") WHERE "report_subscriptions"."enabled" = true and "report_subscriptions"."status" = 'active';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "report_deliveries_slot_uq" ON "report_deliveries" USING btree ("subscription_id","slot");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "report_deliveries_open_idx" ON "report_deliveries" USING btree ("workspace_id","next_attempt_at") WHERE "report_deliveries"."status" in ('pending', 'claimed', 'sending');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "report_deliveries_sent_idx" ON "report_deliveries" USING btree ("workspace_id","sent_at");
