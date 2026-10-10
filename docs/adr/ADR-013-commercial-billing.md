# ADR-013: Commercial billing without a fabricated payment processor

## Status

Accepted

## Context

AERA's product direction includes a 7-day card-free trial, RUB plans, CRM packages, AI Action
packs and add-ons. The foundation previously had only engine entitlements (`MVP_ENTITLEMENTS`)
and no identity-provider checkout. Inventing a live payment processor would violate fail-closed
production composition.

## Decision

- Prices, trial length and entitlement math live in `@aera/domain` as the single catalog.
- `@aera/billing` owns lifecycle, quotes and a `BillingProvider` port. Production uses the
  unconfigured adapter: catalog and trial work; checkout and webhooks refuse until a real
  processor is wired with server-side secrets.
- Paid state changes only after a verified provider webhook. Tests use a recording adapter that
  never auto-succeeds.
- Demo workspaces are billing-exempt so multi-source acceptance (three business connections)
  stays valid. New real workspaces start a 7-day trial via `POST .../billing/start-trial`.
- Invoices are stored only from provider events. The UI shows an empty state, never fake bills.

## Consequences

A visitor can read public `/v1/pricing`. A customer cannot be charged until a processor is
configured. Paused workspaces (expired trial, unpaid after grace) keep data and block new syncs.
