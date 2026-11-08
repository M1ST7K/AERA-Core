-- Provider-wide, account-scoped duplicate protection for REST presets with
-- demonstrably account-specific resource paths or tenant-specific HTTPS origins.
-- Do NOT key on a shared API host (HubSpot, MoySklad etc.) or a display label.
-- Existing duplicate active rows cause migration to fail: never silently delete history.
-- Disconnected sources are excluded, so reconnection can create a new connection.
CREATE UNIQUE INDEX IF NOT EXISTS "connections_active_rest_scoped_resource_uq"
ON "connections" (
  "workspace_id",
  (("config" ->> 'template')),
  (("config" -> 'resources' -> 0 ->> 'path'))
)
WHERE "status" <> 'disconnected'
  AND ("config" ->> 'template') IN
    ('airtable', 'google-analytics', 'google-ads', 'meta-ads')
  AND ("config" -> 'resources' -> 0 ->> 'path') IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "connections_active_rest_scoped_origin_uq"
ON "connections" (
  "workspace_id",
  (("config" ->> 'template')),
  (lower(split_part(split_part("config" ->> 'baseUrl', '://', 2), '/', 1)))
)
WHERE "status" <> 'disconnected'
  AND ("config" ->> 'template') IN ('shopify', 'pipedrive', 'bitrix24')
  AND ("config" ->> 'baseUrl') LIKE 'https://%';
