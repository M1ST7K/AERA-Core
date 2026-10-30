CREATE TABLE IF NOT EXISTS "client_risk_settings" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "rules" jsonb NOT NULL,
  CONSTRAINT "client_risk_settings_workspace_id_workspaces_id_fk"
    FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
    ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "client_risk_episodes" (
  "workspace_id" text NOT NULL,
  "client_type" text NOT NULL,
  "client_id" text NOT NULL,
  "episode" integer DEFAULT 0 NOT NULL,
  "active" boolean DEFAULT false NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "client_risk_episodes_workspace_id_client_type_client_id_pk"
    PRIMARY KEY("workspace_id", "client_type", "client_id"),
  CONSTRAINT "client_risk_episodes_workspace_id_workspaces_id_fk"
    FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
    ON DELETE cascade ON UPDATE no action
);

-- ROLLBACK:
-- DROP TABLE IF EXISTS "client_risk_episodes";
-- DROP TABLE IF EXISTS "client_risk_settings";
