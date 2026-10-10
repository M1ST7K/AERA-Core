# ADR-016: Integration presets on the universal connectors

- Status: Accepted
- Date: 2026-10-10

## Context

Customers want to connect the systems they already use (Bitrix24, MoySklad, HubSpot, Stripe…)
without describing endpoints, pagination and field paths themselves. ADR-013 rules out named
connectors that duplicate the REST connector, and the core must not learn provider names.

## Decision

- A connector-layer package, `@aera/connector-presets`, holds a typed catalog of 50 systems. A
  preset declares only data: the inputs the customer enters (RU/EN labels and help), the
  official documentation it follows, and a template that compiles to an ordinary `rest-api`
  configuration plus mapping profile — or, for systems without a usable token API, the field
  mapping and instructions for an integration platform that pushes AERA Generic Events.
- Compiled presets are validated by the same parsers as hand-made REST sources. A connection
  built from a preset is a normal `rest-api` (or `generic-webhook`) connection; the preset id is
  kept as metadata (`config.template`). The registry, runtime and core are unchanged.
- `@aera/connector-rest` gained provider-neutral capabilities needed by common APIs: header
  templates, API key in the query string, secret path segments, secrets in JSON bodies,
  same-origin token exchange (token kept in memory only), POST list endpoints with body paging,
  cursor/has-more/first-cursor variants, record filters, sync-window placeholders with provider
  date formats and a look-back clamp, naive-local and day-first timestamps, bounded gzip.
  Secrets still come only from `CredentialVault`; egress policy is unchanged; POST is never
  redirected and is used only for list/search endpoints.
- Integration platforms (Albato, Make, Zapier) cannot compute the HMAC signature of ADR-005 /
  blueprint §47. Generic-webhook connections created for them use `verification: 'token'`: a
  random 32-byte secret sent as `X-AERA-Token` (or `Authorization: Bearer`) over HTTPS, compared
  in constant time. There is no replay window; replays are harmless because ingestion is
  idempotent by `event_id`. HMAC remains the default for every other sender.

## Consequences

- New systems are added as reviewed data with a contract fixture, not as new connector code.
- Preset accuracy depends on the providers' public documentation; each preset cites it and each
  `api` preset has a docs-shaped contract test.
- Token-verified webhooks trade replay protection for compatibility; the token can be rotated by
  recreating the source.
