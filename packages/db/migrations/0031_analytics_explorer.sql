CREATE TYPE "public"."analytics_view_visibility" AS ENUM('personal', 'shared');
--> statement-breakpoint
CREATE TABLE "analytics_views" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "owner_user_id" text NOT NULL,
  "name" text NOT NULL,
  "visibility" "analytics_view_visibility" NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "version" integer NOT NULL,
  "state" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_annotations" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "author_user_id" text NOT NULL,
  "metric_key" text,
  "period_from" timestamp with time zone NOT NULL,
  "period_to" timestamp with time zone NOT NULL,
  "body" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "analytics_views" ADD CONSTRAINT "analytics_views_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "analytics_annotations" ADD CONSTRAINT "analytics_annotations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "analytics_views_workspace_idx" ON "analytics_views" USING btree ("workspace_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "analytics_views_personal_default_idx" ON "analytics_views" USING btree ("workspace_id","owner_user_id") WHERE "is_default" = true AND "visibility" = 'personal';
--> statement-breakpoint
CREATE UNIQUE INDEX "analytics_views_shared_default_idx" ON "analytics_views" USING btree ("workspace_id") WHERE "is_default" = true AND "visibility" = 'shared';
--> statement-breakpoint
CREATE INDEX "analytics_annotations_workspace_idx" ON "analytics_annotations" USING btree ("workspace_id","period_from");
