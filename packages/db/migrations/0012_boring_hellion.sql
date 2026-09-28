CREATE TABLE "retention_policies" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"raw_envelope_days" integer NOT NULL,
	"canonical_record_days" integer NOT NULL,
	"operational_signal_days" integer NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "retention_policies" ADD CONSTRAINT "retention_policies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;