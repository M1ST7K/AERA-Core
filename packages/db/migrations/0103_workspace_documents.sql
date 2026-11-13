-- Small per-workspace product documents (signal suppressions, imported plans, call scripts,
-- follow-ups, bot onboarding). JSON is validated per collection in the API; no secrets.
-- Rollback: DROP TABLE IF EXISTS "workspace_documents";
CREATE TABLE IF NOT EXISTS "workspace_documents" (
  "workspace_id" text NOT NULL,
  "collection" text NOT NULL,
  "id" text NOT NULL,
  "doc" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "workspace_documents_workspace_id_collection_id_pk" PRIMARY KEY("workspace_id","collection","id")
);
--> statement-breakpoint
ALTER TABLE "workspace_documents" ADD CONSTRAINT "workspace_documents_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_documents_collection_idx" ON "workspace_documents" USING btree ("workspace_id","collection","created_at");
