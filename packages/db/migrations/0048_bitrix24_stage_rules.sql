-- Existing Bitrix24 catalog sources get the same rules as newly connected ones: deal stages of
-- funnels N > 0 (`C<N>:<STATUS>`) map by their status, and leads are skipped as unavailable when
-- crm.settings.mode.get reports the simple CRM mode (2). Only keys are added to the stored REST
-- configuration; code that does not know them ignores them, so a rollback needs no data change.
-- Reversible: remove "statusFormat" and "availability" from the resources of these connections.
UPDATE "connections" AS c
SET "config" = jsonb_set(c."config", '{resources}', (
  SELECT jsonb_agg(
    CASE
      WHEN r->>'key' = 'deals' AND r->>'path' = '/crm.deal.list.json'
        THEN r || '{"statusFormat":"pipeline_prefix"}'::jsonb
      WHEN r->>'key' = 'leads' AND r->>'path' = '/crm.lead.list.json'
        THEN r || '{"availability":{"path":"/crm.settings.mode.get.json","valuePath":"result","available":["1"],"unavailable":["2"]}}'::jsonb
      ELSE r
    END ORDER BY e.ord)
  FROM jsonb_array_elements(c."config"->'resources') WITH ORDINALITY AS e(r, ord)
))
WHERE c."provider_key" = 'rest-api'
  AND c."config"->>'template' = 'bitrix24'
  AND jsonb_typeof(c."config"->'resources') = 'array'
  AND jsonb_array_length(c."config"->'resources') > 0;
