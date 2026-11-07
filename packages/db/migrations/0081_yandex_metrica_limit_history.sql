-- Some workspaces allow virtually unlimited historic lookback (1,000,000 days).
-- The preexisting Metrica report does not clamp date1, so its first sync can
-- request dates before year 1 and receive HTTP 400. Keep the verified-working
-- revenue metric unchanged; preserve OAuth tokens, source IDs, mappings and cursors.
-- Idempotent correction of the one known supported template only.
UPDATE connections
SET config = jsonb_set(config, '{resources,0,maxLookbackDays}', '365'::jsonb, true)
WHERE status <> 'disconnected'
  AND config ->> 'template' = 'yandex_metrica'
  AND config #>> '{resources,0,key}' = 'purchases'
  AND config #>> '{resources,0,query,ids}' ~ '^[1-9][0-9]{0,19}$'
  AND config #> '{resources,0,maxLookbackDays}' IS NULL;

-- Rollback only this key, if needed:
-- UPDATE connections SET config = config #- '{resources,0,maxLookbackDays}'
-- WHERE config ->> 'template'='yandex_metrica'
--   AND config #>> '{resources,0,maxLookbackDays}'='365';
