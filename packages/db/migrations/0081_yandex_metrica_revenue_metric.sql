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
