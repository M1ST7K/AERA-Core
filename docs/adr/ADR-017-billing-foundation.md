# ADR-017: Billing foundation is versioned, tenant-safe, and not an access authority

- Status: Accepted
- Date: 2026-09-29
- Relates to: AERA PRODUCT LOGIC BLUEPRINT v1, phases 4–7

## Context

AERA must sell plans without collapsing identity, payment, product access, CRM connections and commercial slots into one state machine.

The Blueprint requires:

- Payment != Access.
- Plan != Entitlements.
- Integration != paid IntegrationSlot.
- Trial starts from the first working business integration, not from registration or billing.
- Public price changes must not silently rewrite existing subscriptions.

## Decision

### 1. TrialGrant remains the trial authority

Billing may mirror a canonical TrialGrant into Subscription as TRIALING or EXPIRED for commercial lifecycle visibility.

Billing must never create, move, extend, or independently infer a trial. A conflicting mirror is rejected.

### 2. Prices are immutable versions

Plan describes a commercial product. PlanPrice is a versioned price with currency, integer minor amount, billing period, active_from and optional active_until.

A BASE_PLAN subscription item points to a concrete plan_price_id. A later public price version therefore does not mutate the commercial basis of an existing subscription.

Initial monthly RUB prices are START — 2,990 RUB; BUSINESS — 6,990 RUB; PRO — 14,990 RUB. The API, not frontend code, is the price authority.

### 3. Subscription items model what is purchased

A Subscription is the commercial lifecycle aggregate. Purchased components are represented as SubscriptionItems.

Phase 5 defines BASE_PLAN (quantity exactly 1, bound to a PlanPrice) and CRM_SLOT (positive quantity up to 10). Future add-ons extend SubscriptionItem instead of adding plan-specific boolean columns to Subscription.

### 4. IntegrationSlot is separate from Integration

A connected CRM does not itself prove that a paid slot exists. IntegrationSlot has AVAILABLE, OCCUPIED and SUSPENDED states. Only OCCUPIED may reference an Integration, and it must be a business connection in the same workspace.

Reducing CRM-slot quantity below the number of occupied slots is rejected. Free excess slots are suspended instead of deleting integrations.

### 5. Tenant boundaries are checked in the repository

Foreign keys alone do not prove that referenced rows belong to the same workspace. The repository rejects cross-workspace SubscriptionItem, IntegrationSlot and Integration references, and rejects slot assignment to auxiliary integrations.

### 6. Payment provider remains non-authoritative in Phase 5

The Phase 5 fake provider can create provider-shaped pending references for tests only. It has no success method and cannot move a Subscription to ACTIVE. Verified payment activation and webhook idempotency belong to the Payment Provider phase.

### 7. Entitlements remain separate

Billing stores commercial facts. It does not decide feature access. Phase 6 derives Entitlements from trial/subscription/commercial state; Phase 5 does not authorize product features from a plan name.

## Consequences

- pricing can change without rewriting historic commercial state;
- a payment provider can be introduced without redesigning plans or subscriptions;
- tenant leakage through cross-workspace billing references is rejected server-side;
- trial anti-abuse remains centralized in TrialGrant;
- future entitlements can consume billing facts without Billing becoming an authorization layer.
