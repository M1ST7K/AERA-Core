-- Monthly sales targets per manager or for the whole team ('*'). Actuals are computed, not stored.
CREATE TABLE IF NOT EXISTS "sales_plans" (
	"workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"period" text NOT NULL,
	"owner_key" text NOT NULL,
	"metric" text NOT NULL,
	"target" bigint NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" text,
	CONSTRAINT "sales_plans_pk" PRIMARY KEY ("workspace_id", "period", "owner_key", "metric")
);
