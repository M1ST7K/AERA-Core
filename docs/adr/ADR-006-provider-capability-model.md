# ADR-006: Capabilities drive behaviour

- Status: Accepted
- Date: 2026-09-24

## Context

Categories such as "CRM" or "ERP" say little about what a system actually provides.

## Decision

- `ConnectorCapabilities` declares entity support (customers, leads, opportunities, bookings, orders, payments, products, …, `webSessions`), value semantics (`expectedValue`, `verifiedRevenue`), sync modes and write-back. Write-back is false everywhere in the MVP (ADR-011).
- Funnel stages, KPI selection, authority suggestions and metric availability (`UNAVAILABLE` with `CAPABILITY_MISSING`) are all derived from capabilities.

## Consequences

- A generic webhook source that sends only payments behaves exactly like any other payment source.
