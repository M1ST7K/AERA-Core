# ADR-019: Payment webhook is the only payment authority

- Status: Accepted
- Date: 2026-09-29
- Relates to: AERA PRODUCT LOGIC BLUEPRINT v1, Phase 7

## Context

AERA now has separate Identity, Workspace, Trial, Billing and Entitlements authorities. Phase 7 must add real-money lifecycle semantics without collapsing Payment into Access or trusting browser state.

## Decision

### 1. Checkout is a server-owned commercial snapshot

The client selects a PlanCode, billing period and one supported extra-CRM-slot package. It never supplies a trusted amount.

The backend resolves the currently active versioned PlanPrice and optional CrmAddonPrice, calculates amountMinor, and persists those exact price IDs in CheckoutAttempt before asking a provider to create a session.

CheckoutAttempt is idempotent by workspace + idempotency_key. Reusing a key with a different request fingerprint is rejected.

### 2. Provider success redirect is not payment proof

The billing result page may poll checkout status. It cannot set Payment status, activate Subscription or write EntitlementGrant.

Only a verified provider webhook may perform those transitions.

### 3. Webhooks are verified, durable and replay-safe

The provider adapter verifies signature/authenticity before an event is accepted.

Webhook events are durable and unique by provider + provider_event_id. Reusing an event ID with a different normalized payload is rejected. A previously failed event may be retried with the same immutable payload; a processed event is a no-op.

This permits recovery from partial processing such as Payment persisted but Subscription/Entitlements not yet updated.

### 4. Payment and payment attempts are separate

Payment is the invoice/payment object. PaymentAttempt records individual attempts so one failed attempt can be followed by a later successful attempt.

A late failed attempt cannot downgrade an already SUCCEEDED, PARTIALLY_REFUNDED or REFUNDED payment.

### 5. Subscription lifecycle is provider-driven after paid activation

Verified success may activate or renew Subscription. Provider lifecycle events may move it through ACTIVE, PAST_DUE, GRACE_PERIOD, CANCELED and EXPIRED.

Cancellation requested by the owner sets cancel_at_period_end while Subscription remains ACTIVE until the provider reports the effective terminal state. Resume clears that schedule through the provider first.

Refund state is recorded on Payment and never deletes workspace data.

### 6. Paid activation writes commercial EntitlementGrants

Paid activation writes PLAN grants and, when applicable, an ADDON grant for total CRM capacity. Entitlements remain the access authority; Payment does not authorize features directly.

The approved commercial values encoded by the translator are: START 3 members / 30-day history / no API / no advanced analytics; BUSINESS 15 / 180 / API / advanced analytics; PRO 50 / effectively unlimited history / API / advanced analytics. All paid plans enable dashboard, exports and AI access and include one CRM. A CRM add-on grant overrides the base CRM limit with the purchased total capacity.

### 7. Prices are versioned

Base monthly prices remain 2,990 / 6,990 / 14,990 RUB. Annual base prices are 29,900 / 69,900 / 149,900 RUB.

Monthly CRM packages are +1 = 1,490 RUB, +3 = 3,490 RUB, +5 = 4,990 RUB, and +9 extra (10 total) = 7,990 RUB.

No annual CRM add-on price has been approved. YEAR checkout with extra CRM slots therefore fails closed with CRM_ADDON_PERIOD_UNAVAILABLE rather than inventing a price.

### 8. Provider selection is explicit

Core depends on a PaymentProvider port. Production composition uses an unconfigured adapter until a concrete provider is deliberately selected and configured. Tests use a signed HMAC sandbox adapter.

A test adapter must never be silently promoted to production.

## Consequences

- browser redirects cannot activate access;
- provider event replay is deterministic;
- historic checkout economics survive later public price changes;
- Billing, Payment and Entitlements remain separate authorities;
- provider integration can be added without redesigning product state;
- Phase 8 can build billing UI against stable backend contracts.
