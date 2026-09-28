CREATE TABLE "investigations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"trigger_kind" text NOT NULL,
	"trigger_id" text NOT NULL,
	"trigger_type" text NOT NULL,
	"title_key" text NOT NULL,
	"status" text NOT NULL,
	"period_from" timestamp with time zone NOT NULL,
	"period_to" timestamp with time zone NOT NULL,
	"comparison_from" timestamp with time zone NOT NULL,
	"comparison_to" timestamp with time zone NOT NULL,
	"primary_metric_key" text,
	"evidence" jsonb NOT NULL,
	"hypotheses" jsonb NOT NULL,
	"confidence" text NOT NULL,
	"estimated_impact" jsonb,
	"recommendations" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "investigations" ADD CONSTRAINT "investigations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "investigations_workspace_created_idx" ON "investigations" USING btree ("workspace_id","created_at");