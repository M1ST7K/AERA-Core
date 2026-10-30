CREATE TABLE IF NOT EXISTS "client_risk_settings" (
  "workspace_id" text PRIMARY KEY NOT NULL,
  "rules" jsonb NOT NULL,
  CONSTRAINT "client_risk_settings_workspace_id_workspaces_id_fk"
    FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
    ON DELETE cascade ON UPDATE no action
);

-- ROLLBACK:
-- DROP TABLE IF EXISTS "client_risk_settings";
