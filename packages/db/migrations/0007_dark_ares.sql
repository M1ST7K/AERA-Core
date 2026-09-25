CREATE TABLE "dashboard_layouts" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"dashboard_id" text NOT NULL,
	"schema_version" integer NOT NULL,
	"layout" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dashboard_layouts_workspace_id_user_id_dashboard_id_pk" PRIMARY KEY("workspace_id","user_id","dashboard_id")
);
--> statement-breakpoint
ALTER TABLE "dashboard_layouts" ADD CONSTRAINT "dashboard_layouts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dashboard_layouts_user_idx" ON "dashboard_layouts" USING btree ("user_id","dashboard_id");