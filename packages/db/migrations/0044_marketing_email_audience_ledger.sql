CREATE TABLE lifecycle_email_audiences (
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  resource_id text NOT NULL,
  contact_ids jsonb NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, resource_id),
  CONSTRAINT lifecycle_email_audience_ids CHECK (jsonb_typeof(contact_ids) = 'array' AND jsonb_array_length(contact_ids) BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE lifecycle_email_deliveries (
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  effect_id text NOT NULL,
  resource_id text NOT NULL,
  contact_id text NOT NULL,
  recipient text,
  subject text NOT NULL,
  body text NOT NULL,
  status text NOT NULL,
  provider_acceptance_id text,
  attempts integer NOT NULL,
  error text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, effect_id, contact_id),
  CONSTRAINT lifecycle_email_delivery_status CHECK (status IN ('queued', 'retrying', 'accepted', 'failed', 'uncertain')),
  CONSTRAINT lifecycle_email_delivery_attempts CHECK (attempts >= 0),
  CONSTRAINT lifecycle_email_delivery_acceptance CHECK (status <> 'accepted' OR (provider_acceptance_id IS NOT NULL AND length(trim(provider_acceptance_id)) > 0))
);
--> statement-breakpoint
CREATE INDEX lifecycle_email_deliveries_workspace_status_idx ON lifecycle_email_deliveries(workspace_id, status);
