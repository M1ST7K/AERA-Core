-- Knowledge base: categories, articles with search fields and votes, the public help center.
-- Articles created earlier as customer-lifecycle resources (kind 'article') are copied in once.
-- Rollback: DROP TABLE IF EXISTS "service_help_centers", "service_kb_articles", "service_kb_categories";
CREATE TABLE IF NOT EXISTS "service_kb_categories" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "name" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "position" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "service_kb_categories" ADD CONSTRAINT "service_kb_categories_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_kb_categories_workspace_idx" ON "service_kb_categories" USING btree ("workspace_id","position");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "service_kb_articles" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "category_id" text,
  "title" text NOT NULL,
  "slug" text NOT NULL,
  "summary" text DEFAULT '' NOT NULL,
  "body" text NOT NULL,
  "keywords" jsonb NOT NULL,
  "status" text NOT NULL,
  "views" integer DEFAULT 0 NOT NULL,
  "helpful_yes" integer DEFAULT 0 NOT NULL,
  "helpful_no" integer DEFAULT 0 NOT NULL,
  "author_id" text,
  "published_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "service_kb_articles_status_check" CHECK ("status" in ('draft', 'published', 'archived'))
);
--> statement-breakpoint
ALTER TABLE "service_kb_articles" ADD CONSTRAINT "service_kb_articles_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "service_kb_articles" ADD CONSTRAINT "service_kb_articles_category_id_service_kb_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."service_kb_categories"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_kb_articles_workspace_idx" ON "service_kb_articles" USING btree ("workspace_id","status","updated_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "service_kb_articles_slug_uq" ON "service_kb_articles" USING btree ("workspace_id","slug");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "service_help_centers" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "public_key" text NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "title" text NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "service_help_centers" ADD CONSTRAINT "service_help_centers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "service_help_centers_key_uq" ON "service_help_centers" USING btree ("public_key");
--> statement-breakpoint
INSERT INTO "service_kb_articles" ("id", "workspace_id", "category_id", "title", "slug", "summary", "body", "keywords", "status", "published_at", "created_at", "updated_at")
SELECT 'kba_' || r."id", r."workspace_id", NULL, r."name", 'article-' || substr(md5(r."id"), 1, 10), '', coalesce(r."body", ''), '[]'::jsonb,
  CASE WHEN r."publish_state" = 'published' THEN 'published' ELSE 'draft' END,
  CASE WHEN r."publish_state" = 'published' THEN r."updated_at" ELSE NULL END,
  r."updated_at", r."updated_at"
FROM "lifecycle_resources" r
WHERE r."kind" = 'article'
ON CONFLICT DO NOTHING;
