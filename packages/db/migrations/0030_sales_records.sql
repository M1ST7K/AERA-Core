CREATE TABLE "sales_records" (
	"workspace_id" text NOT NULL,
	"id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text,
	"owner_id" text,
	"subject_type" text,
	"subject_id" text,
	"currency" text,
	"amount_minor" bigint,
	"period_start" text,
	"period_end" text,
	"search_text" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "sales_records_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "sales_records" ADD CONSTRAINT "sales_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "sales_records_kind_idx" ON "sales_records" USING btree ("workspace_id","kind","updated_at");
--> statement-breakpoint
CREATE INDEX "sales_records_subject_idx" ON "sales_records" USING btree ("workspace_id","subject_type","subject_id");
