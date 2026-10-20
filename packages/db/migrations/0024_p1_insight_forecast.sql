CREATE TYPE "public"."insight_lifecycle" AS ENUM('OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED');
--> statement-breakpoint
CREATE TABLE "insight_states" (
  "workspace_id" text NOT NULL,
  "fingerprint" text NOT NULL,
  "lifecycle" "insight_lifecycle" DEFAULT 'OPEN' NOT NULL,
  "usefulness" text,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "insight_states_workspace_id_fingerprint_pk" PRIMARY KEY("workspace_id","fingerprint"),
  CONSTRAINT "insight_states_usefulness_check" CHECK ("usefulness" is null or "usefulness" in ('USEFUL', 'NOT_USEFUL'))
);
--> statement-breakpoint
ALTER TABLE "insight_states" ADD CONSTRAINT "insight_states_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "insight_states_workspace_idx" ON "insight_states" USING btree ("workspace_id","updated_at");
--> statement-breakpoint
CREATE TABLE "forecast_snapshots" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "horizon" text NOT NULL,
  "as_of" timestamp with time zone NOT NULL,
  "projected_minor" integer,
  "actual_minor" integer,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "forecast_snapshots_horizon_check" CHECK ("horizon" in ('D30', 'D14', 'D7'))
);
--> statement-breakpoint
ALTER TABLE "forecast_snapshots" ADD CONSTRAINT "forecast_snapshots_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "forecast_snapshots_workspace_idx" ON "forecast_snapshots" USING btree ("workspace_id","as_of");
