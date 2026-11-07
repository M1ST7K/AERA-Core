-- Correct the invalid metric used by legacy Yandex Metrica OAuth sources.
-- Only the exact known-bad preset/query is changed; no tokens, identity, mapping,
-- sync cursor, data rows, non-Metrica configurations or disconnected history change.
-- New connections use the corrected @aera/connector-presets build() definition.
-- Rollback (only if required): set the same narrowly scoped metric back in a
-- transaction; that restores the old invalid query, so prefer restoring the app image.
UPDATE connections
SET config = jsonb_set(
  config,
  '{resources,0,query,metrics}',
  to_jsonb('ym:s:ecommerceRUBConvertedRevenue'::text),
  false
)
WHERE status <> 'disconnected'
  AND config ->> 'template' = 'yandex_metrica'
  AND config #>> '{resources,0,query,metrics}' = 'ym:s:ecommerceRevenue'
  AND config #>> '{resources,0,key}' = 'purchases'
  AND config #>> '{resources,0,query,ids}' ~ '^[0-9]{1,20}$';

-- Persist the same 365-day cap for already connected Metrica sources, including the
-- active counter. Without this a workspace with a very large history entitlement
-- sends an invalid negative-year date1 and Metrica rejects every sync. No credentials
-- or cursors change; other preset versions and disconnected rows are untouched.
UPDATE connections
SET config = jsonb_set(
  config,
  '{resources,0,maxLookbackDays}',
  '365'::jsonb,
  true
)
WHERE status <> 'disconnected'
  AND config ->> 'template' = 'yandex_metrica'
  AND config #>> '{resources,0,key}' = 'purchases'
  AND config #>> '{resources,0,query,ids}' ~ '^[0-9]{1,20}$'
  AND config #> '{resources,0,maxLookbackDays}' IS NULL;
