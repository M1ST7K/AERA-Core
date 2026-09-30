# ADR-020: Billing UI is a server-authoritative projection

- Status: Accepted
- Date: 2026-09-30
- Relates to: AERA PRODUCT LOGIC BLUEPRINT v1, Implementation Phase 8

## Context

Phase 8 adds the user-facing billing surface on top of the webhook-authoritative payment core from ADR-019.

The UI must support pricing, checkout result, subscription settings, payment history, upgrade, downgrade, cancel and resume without reintroducing business authority into Desktop.

## Decision

### 1. Pricing is readable; billing mutations are owner-only

The versioned pricing catalog remains readable without billing authority.

Workspace billing summary, payment history, checkout status, plan changes, cancellation and resume require the server-side billing.manage permission.

Desktop mirrors this by keeping pricing readable while gating owner-only Billing Center routes before protected queries execute.

### 2. Desktop never calculates trusted money

Desktop renders server price versions and sends only:

- planCode
- billingPeriod
- CRM add-on selection
- downgrade keep-selection

It never sends a trusted amount, proration value or paid-state transition.

### 3. Checkout result is status polling only

The result screen reads CheckoutAttempt status from the backend.

A provider redirect or result route never marks payment, subscription or entitlements successful.

The provider redirect URL is recovered from server checkout state first; sessionStorage is only a convenience fallback.

### 4. Client retries reuse one commercial idempotency key

Pricing keeps a stable idempotency key for the same commercial selection while a request is unresolved.

A network timeout therefore retries the same backend intent instead of minting a competing checkout or plan-change request.

### 5. Subscription changes are durable requests

Upgrade/downgrade is represented by SubscriptionChangeRequest with:

- workspace and subscription identity
- request fingerprint
- source price/capacity snapshot
- target price/capacity snapshot
- IMMEDIATE or NEXT_PERIOD mode
- keepIntegrationIds for CRM reduction
- provider change identity
- effective/apply timestamps

Only one REQUESTED/PROVIDER_ACCEPTED change may be open per workspace.

### 6. Upgrade/downgrade classification is server-owned

Desktop does not decide whether a change is immediate or next-period.

PaymentService compares the current paid configuration with the trusted target quote.

Capacity or plan reductions are NEXT_PERIOD. Non-reducing changes are IMMEDIATE.

### 7. CRM downgrade never disconnects integrations before provider confirmation

When a downgrade would reduce capacity below current usage, the owner must select exactly which integrations remain.

The selection is persisted with the change request.

Connections are only removed from the active set after the provider-confirmed subscription.configuration_changed event has updated commercial state.

### 8. Current and next subscription state are both visible

Billing Center shows the current paid configuration and any pending target plan/capacity/effective date.

Pending target plans are resolved by persisted plan id, not only through the current public catalog, so hidden/legacy plans remain explainable.

### 9. Public catalog removal does not erase historical billing context

Current and pending paid configurations retain exact PlanPrice / CrmAddonPrice references.

Billing UI may display historical/hidden configuration even when it is no longer offered for new checkout.

### 10. Past-due/grace state does not offer invalid plan-change actions

When Subscription is PAST_DUE or GRACE_PERIOD, the UI shows recovery state instead of offering a change-plan action that the backend will reject.

### 11. Payment history is read-only provider-backed evidence

Billing history renders durable Payment records and available provider document URLs.

The UI does not synthesize invoices, receipts or payment success.

## Consequences

- Billing UI can evolve independently without becoming a second billing engine.
- Direct URL access does not cause protected billing queries for non-owners.
- Network retries remain idempotent.
- Downgrades preserve current access until the provider-confirmed effective period.
- Legacy/public-plan edge cases remain explainable in the Billing Center.
- Desktop remains a projection of Billing + Entitlements state rather than an authority.
