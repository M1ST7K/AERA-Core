# ADR-004: One to three business sources; auxiliary sources are separate

- Status: Accepted
- Date: 2026-09-24

## Context

The MVP entitlement allows up to three business systems per workspace. Slots must not be pre-typed ("slot 1 = CRM").

## Decision

- A `Connection` has `kind: business | auxiliary` and a user-orderable `position`. `assertCanAddBusinessConnection` enforces `maxBusinessConnections` (3).
- Auxiliary sources (AERA tracking, web analytics, ad spend) never consume a slot.
- A source whose only data capability is `adSpend` (an ad cabinet) is auxiliary by
  `connectionKindFor`; it never needs a free slot to connect (ADR-018).
- Amendment (2026-12, owner-approved: plans limit CRMs): a payment-only source (declares
  `payments` and no other business capability, e.g. a bank statement or an acquiring account)
  stays `kind: business` for analytics but does not occupy a slot. `occupiesSourceSlot` is the
  single rule; both stores repeat it atomically under the slot lock, and the connections API
  reports `businessSlots.used` with it. A payment-only source cannot be edited into a
  slot-occupying one; that needs a new connection.
- The same provider can be connected twice. Connections are keyed by id, never by provider.
- Behaviour comes from declared **capabilities**, never from category or provider name (ADR-006).

## Consequences

- Acceptance tests cover workspaces with 1, 2 and 3 sources, the same provider twice, and degraded sources (`acceptance.test.ts`).
- Home KPIs are chosen from the available capabilities (`selectHomeKpis`), so a pipeline-only workspace never shows a "paid revenue" slot.
