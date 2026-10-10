# ADR-019: Payment provider is webhook-authoritative and replay-safe

- Status: Accepted
- Date: 2026-09-30
- Relates to: AERA PRODUCT LOGIC BLUEPRINT v1, sections 23–28 and 32–36

## Context

AERA must accept money without allowing browser redirects, frontend totals, retries, or out-of-order provider events to become product-access authority.

The Blueprint requires:

- frontend sends a commercial selection, never a trusted amount;
- backend creates CheckoutAttempt and provider checkout session;
- success URL only polls checkout status;
- verified provider webhook is the source of truth for paid activation;
- provider_event_id is idempotent;
- Payment and PaymentAttempt are separate entities;
- failed renewals progress through PAST_DUE / GRACE_PERIOD / EXPIRED without deleting customer data;
- cancellation takes effect at period end and can be resumed.

## Decision

### 1. Checkout amount is calculated only from versioned backend prices

Checkout references concrete PlanPrice and optional CrmAddonPrice ids. The request contains plan code, billing period and CRM capacity choice only. No client amount is accepted.

Phase 7 materializes these monthly price versions:

- START / BUSINESS / PRO: 2,990 / 6,990 / 14,990 RUB;
- CRM add-ons: +1 = 1,490 RUB, +3 = 3,490 RUB, +5 = 4,990 RUB, +9 = 7,990 RUB.

Annual billing is not approved by the Blueprint and is not materialized in the Phase 7 runtime. The current BillingPeriod remains MONTH, so this phase does not invent yearly prices or expose a partial mixed-period checkout.

### 2. Checkout is idempotent before contacting the provider

A workspace-scoped Idempotency-Key claims one CheckoutAttempt. Reusing the same key with the same request returns the existing attempt. Reusing it with a different request fingerprint is a conflict.

Only one CREATED / PROVIDER_PENDING checkout may exist per workspace. A second commercial intent receives CHECKOUT_IN_PROGRESS rather than creating another provider session. If the process crashes after the durable claim, the same idempotency key resumes the CREATED attempt; provider adapters must make checkout creation idempotent by checkoutAttemptId.

### 3. Browser return URLs never activate access

The result URL is server-configured. Provider redirects may only lead the UI to poll checkout status. Subscription activation is impossible from the success redirect.

### 4. Webhook is the paid-state authority

The provider adapter verifies and normalizes the webhook before PaymentService processes it.

Processing order is:

1. verify provider request;
2. normalize provider event;
3. claim durable webhook event by provider + provider_event_id;
4. reject event-id reuse with a changed payload;
5. apply payment/subscription state;
6. persist Payment and PaymentAttempt;
7. materialize approved commercial entitlements;
8. mark webhook processed.

A FAILED webhook row is retryable. A PROCESSED webhook is a no-op replay.

### 5. Provider lifecycle events have an ordering watermark

Subscription.provider_state_updated_at records the occurred_at value of the newest provider event allowed to mutate subscription lifecycle.

Events strictly older than that watermark may still be stored as payment history when appropriate, but cannot roll lifecycle state backwards. Events with the same timestamp remain replayable so a partially completed webhook can finish downstream persistence.

### 6. Payment status is monotonic across attempts

A late failed attempt cannot downgrade a SUCCEEDED / REFUNDED / PARTIALLY_REFUNDED payment. Initial checkout failures never turn an already active subscription PAST_DUE. Only renewal failures without a checkout attempt may move ACTIVE to PAST_DUE.

### 7. Subscription items preserve the exact purchased price versions

BASE_PLAN must reference a PlanPrice for the subscription plan and no CRM add-on price.

CRM_SLOT quantity is total CRM capacity. One included slot has no add-on price. Quantity above one requires a CrmAddonPrice whose extraSlots equals quantity minus one.

The DB adapter validates these relationships in addition to relational foreign keys.

### 8. Entitlements are recalculated from approved commercial facts only

Phase 7 materializes the already-approved CRM capacity rule: one included CRM plus the purchased CRM add-on package.

Commercial grants remain valid through PAST_DUE / GRACE_PERIOD rather than expiring mechanically at current_period_end. When a later successful paid configuration removes the CRM add-on, the previous ADDON grant is explicitly ended at the new period start so stale paid capacity cannot survive reactivation or downgrade.

It does not invent START / BUSINESS / PRO feature differences. Other PLAN entitlements remain behind the explicit plan-to-entitlements matrix boundary recorded in ADR-018.

### 9. Provider selection remains explicit

The production composition uses an unconfigured provider adapter until a real payment service provider is selected and credentials/webhook verification are configured.

Tests use a deterministic HMAC-signed sandbox adapter. The sandbox adapter is not production fallback.

### 10. Payment persistence lands without changing billing period semantics

Migration 0016 adds provider lifecycle watermarking, CRM add-on prices, CheckoutAttempt, Payment, PaymentAttempt and durable webhook-event persistence.

It deliberately does not alter billing_period or seed YEAR prices. Annual billing is therefore not half-enabled in storage while still unavailable in product flows.

## Consequences

- frontend compromise cannot change trusted checkout totals or activate access;
- webhook retries are safe and provider event-id reuse with altered payload fails closed;
- delayed provider events cannot resurrect an expired subscription;
- existing subscriptions retain concrete historical price versions;
- money records and subscription access remain separate but coordinated;
- a real provider adapter can be added without changing product-facing payment semantics;
- plan change/proration and the full Billing Center can build on this payment core without moving financial arithmetic into AERA.
