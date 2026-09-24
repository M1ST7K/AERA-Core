# ADR-003: Provider-agnostic canonical domain

- Status: Accepted
- Date: 2026-09-24

## Context

AERA must sit above any CRM, ERP or booking system. If the core knew provider names or fields, every new connector would change metrics.

## Decision

- `@aera/domain` defines canonical types (customer, lead, opportunity, booking, order, payment, product, service, staff, location, web_session), outcome states, money in integer minor units, trust classes and data-quality issues.
- A provider record becomes exactly one `CanonicalRecord` per connection. Its id is deterministic: `rec_ + sha256(connection|type|id)`.
- Records from different sources are never merged by overwriting. The identity graph joins them.
- `@aera/domain` imports nothing from `@aera/*`, and core packages may not import `@aera/connector-*` (enforced by ESLint).

## Consequences

- Adding a provider means adding a connector package, with no core changes unless an ADR documents a genuine canonical gap.
- Some provider richness is dropped at the boundary on purpose; `presentFields` and `nativeStatus` keep what data-quality checks need.
