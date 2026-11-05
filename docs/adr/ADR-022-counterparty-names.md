# ADR-022: Real client, company and deal names from sources

Status: accepted, 2026-11-05 (owner decision).

## Context

ADR-015 kept amoCRM contacts nameless. A contact carried only its id and a phone hash, and the
connector gave it the label `amoCRM #id`. Deal names were dropped. The cabinet therefore showed
labels such as «Сделка 10234», which look like names but are codes. Owners could not tell which
client a deal belonged to. Other sources (Bitrix24 `NAME`, МойСклад `counterparty.name`,
1С `Description`) already kept names.

## Decision

- Connectors keep the client, company and deal name exactly as the source gives it. amoCRM now
  reads contact `name` (or `first_name` + `last_name`) and the deal `name`, trimmed to 160
  characters. Phones, e-mails, notes and custom field values are still not stored. Phones travel
  only as a hash, for call matching.
- Every connector does the same, not only amoCRM. The REST presets map the deal or order
  title: Bitrix24 `TITLE`, МойСклад `name`, 1С `Number`, SalesapCRM, ПланФикс, InSales, HubSpot
  `dealname`, Pipedrive, Copper, Keap, Zendesk Sell, Odoo, Shopify, WooCommerce and
  ActiveCampaign. The generic REST connector and the webhook connector carry a mapped `label` onto
  deals, orders, bookings and payments. Client names were already mapped for those sources.
- When the source has no name, a connector never makes one up (at most the bare source number), and the
  cabinet shows the source number marked as a number.
- `GET /records/synced` returns `counterparty` for each deal. This is the client the source
  links the deal to inside the same connection: its id, source number and name, or a null name.
- The names are the workspace's data. They may be sent to the AI provider as they are, without
  masking, because that provider processes data in Russia (Cloud.ru). The privacy policy says so.
- Contact and deal payload revisions changed (`names-v1`), so the next full reconcile refreshes
  rows that are already stored.

## Consequences

- AERA now stores personal data of the workspace's clients, so the public privacy policy and the
  processing terms must name it (152-ФЗ). The owner approves that wording separately.
- Workspace deletion and export already cover canonical records, so names leave with them.
