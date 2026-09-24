# ADR-009: Deterministic attribution only

- Status: Accepted
- Date: 2026-09-24

## Context

Probabilistic or "AI" attribution cannot be audited by a small-business owner.

## Decision

- A session links to an outcome only through deterministic identifiers: `aera_lead_id`, `purchase_id`, `click_id`, `analytics_client_id`, or exact cross-connection external ids (link rules).
- A match to more than one session is **ambiguous** and therefore UNATTRIBUTED. The first deterministic touch wins.
- Unattributed revenue is shown as its own row ("Источник неизвестен"), and coverage (`revenue_attribution_coverage`, normal ≥ 80%, warning ≥ 50%) is a first-class metric.

## Consequences

- Coverage can be low until clients pass `aera_lead_id` from their forms. That is surfaced as a Data Quality action, not hidden.
