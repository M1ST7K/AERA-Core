CREATE TABLE "business_graph_edges" (
	"workspace_id" text NOT NULL,
	"from_record_id" text NOT NULL,
	"to_record_id" text NOT NULL,
	"relation_type" text NOT NULL,
	"source_connection_id" text,
	"attribution_method" text NOT NULL,
	"confidence" integer NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_to" timestamp with time zone,
	"calculated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "business_graph_edges_workspace_id_from_record_id_to_record_id_relation_type_attribution_method_pk" PRIMARY KEY("workspace_id","from_record_id","to_record_id","relation_type","attribution_method")
);
--> statement-breakpoint
ALTER TABLE "business_graph_edges" ADD CONSTRAINT "business_graph_edges_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_graph_edges" ADD CONSTRAINT "business_graph_edges_from_record_id_canonical_records_id_fk" FOREIGN KEY ("from_record_id") REFERENCES "public"."canonical_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_graph_edges" ADD CONSTRAINT "business_graph_edges_to_record_id_canonical_records_id_fk" FOREIGN KEY ("to_record_id") REFERENCES "public"."canonical_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_graph_edges" ADD CONSTRAINT "business_graph_edges_source_connection_id_connections_id_fk" FOREIGN KEY ("source_connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "business_graph_edges_from_idx" ON "business_graph_edges" USING btree ("workspace_id","from_record_id","relation_type");--> statement-breakpoint
CREATE INDEX "business_graph_edges_to_idx" ON "business_graph_edges" USING btree ("workspace_id","to_record_id","relation_type");