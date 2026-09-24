# ADR-008: Verified revenue semantics

- Status: Accepted
- Date: 2026-09-24

## Context

Mixing "expected" and "paid" money is the most common way BI tools mislead owners.

## Decision

- Revenue types are EXPECTED, COMMITTED, VERIFIED_PAID, REFUNDED, NET_VERIFIED and ATTRIBUTED_VERIFIED. They are never summed across types.
- VERIFIED_PAID counts only confirmed, non-deleted incoming payments from authoritative sources, in the workspace base currency. Other currencies make the metric DEGRADED and raise a `CURRENCY_MISMATCH` issue; they are never converted silently.
- Refunds are tracked as REFUNDED revenue and reduce NET_VERIFIED revenue.
- An unknown value is `null` and renders as "—", never as 0.

## Consequences

- Financial acceptance tests cover 100k expected vs 82k paid, a duplicate webhook, a refund (net 62k), unconfirmed and deleted payments, a USD mismatch, a late payment and a mapping reprocess.
