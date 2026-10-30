-- Existing Bitrix24 catalog sources get the same rule as newly connected ones: when the connected
-- user has no read rights on leads (crm.lead.list or crm.settings.mode.get answers 403
-- "Access denied."), leads are skipped as unknown with their own warning and deals and contacts
-- are still synced. Only a key inside the leads "availability" object is added; code that does
-- not know it ignores it, so a rollback needs no data change.
-- Reversible: remove "onDenied" from the "availability" of the leads resource of these connections.
UPDATE "connections" AS c
SET "config" = jsonb_set(c."config", '{resources}', (
  SELECT jsonb_agg(
    CASE
      WHEN r->>'key' = 'leads' AND r->>'path' = '/crm.lead.list.json'
        AND jsonb_typeof(r->'availability') = 'object'
        THEN jsonb_set(r, '{availability,onDenied}', '"skip"'::jsonb)
      ELSE r
    END ORDER BY e.ord)
  FROM jsonb_array_elements(c."config"->'resources') WITH ORDINALITY AS e(r, ord)
))
WHERE c."provider_key" = 'rest-api'
  AND c."config"->>'template' = 'bitrix24'
  AND jsonb_typeof(c."config"->'resources') = 'array'
  AND jsonb_array_length(c."config"->'resources') > 0;
