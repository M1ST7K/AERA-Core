# ADR-007: Source authority and conflict policy

- Status: Accepted
- Date: 2026-09-24

## Context

With several sources, two systems can disagree about the same outcome, for example on its status or on how much was paid.

## Decision

- `SourceAuthorityPolicy` holds an ordered list of connection ids per concept: `customer_identity`, `outcome_state`, `expected_value`, `paid_revenue`, `product_data`, `web_source`. The earlier connection wins.
- `suggestAuthority` proposes an order from capabilities. The suggestion is never applied silently; the user confirms it (`confirmed: true`), and the confirmation is audited.
- Material disagreements (1% threshold for money) are recorded as `Conflict`s and shown in Data Quality and on the Revenue page. Expected value versus paid is always kept separate, never resolved into one number.

## Consequences

- Payments count only from `paid_revenue`-authoritative connections and are deduplicated per identity cluster, so the same payment reported by two systems is counted once.
