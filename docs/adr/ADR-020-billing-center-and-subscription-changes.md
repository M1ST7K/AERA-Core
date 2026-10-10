# ADR-020: Billing Center and provider-authoritative subscription changes

- Status: Accepted
- Date: 2026-09-30
- Relates to: AERA PRODUCT LOGIC BLUEPRINT v1, sections 36–40

## Context

Phase 7 established that AERA does not trust browser redirects or client-side financial arithmetic. Phase 8 must let an owner inspect billing state, change plan/CRM capacity, cancel, resume, and inspect payment history without weakening that boundary.

The difficult case is downgrade: a lower target may allow fewer CRM integrations, while the current paid period still grants the old capacity.

## Decision

### 1. Billing Center is owner-only

Billing summary, payment history, checkout state, cancellation/resume and plan changes require the server-side `billing.manage` permission.

Desktop pages call owner-only queries only when that permission exists. Hiding a button is never the authorization boundary; the API remains authoritative.

### 2. AERA stores a durable subscription-change intent

Every plan/capacity change creates `SubscriptionChangeRequest` with:

- workspace/subscription identity;
- workspace-scoped Idempotency-Key and request fingerprint;
- source price/capacity snapshot;
- target versioned PlanPrice / CrmAddonPrice;
- target CRM capacity;
- optional explicit list of integrations that remain after a downgrade;
- IMMEDIATE or NEXT_PERIOD mode;
- provider change identity/effective time;
- REQUESTED → PROVIDER_ACCEPTED → APPLIED lifecycle.

A workspace may have only one REQUESTED/PROVIDER_ACCEPTED change at a time.

### 3. Provider remains financial/proration authority

AERA does not calculate provider proration.

`PaymentProvider.changeSubscription()` receives the durable `changeRequestId`, target price identities and mode. Provider adapters must make this operation idempotent by `changeRequestId`.

A provider call succeeding while AERA crashes before saving PROVIDER_ACCEPTED is recoverable: the durable request remains REQUESTED and the same Idempotency-Key replays the same provider operation.

### 4. Upgrade is not locally applied from the HTTP response

The HTTP change-plan response records provider acceptance only.

The actual Subscription/SubscriptionItems/Entitlements change happens only after a verified `subscription.configuration_changed` provider webhook whose target identities match the durable request.

### 5. Downgrade applies no earlier than the next paid period

Any plan downgrade or CRM-capacity reduction uses NEXT_PERIOD.

A NEXT_PERIOD provider event is rejected if its new `currentPeriodStart` is earlier than the stored effective time.

Until then, the existing subscription and integrations remain unchanged.

### 6. CRM reduction requires an explicit keep-selection when necessary

If active business integrations exceed the target total capacity, the request must contain exactly the target number of active integration IDs to keep.

The provider-confirmed commercial state is applied first. Entitlements are updated second. Only then are non-selected CRM connections disconnected.

This order prevents a partial failure from deleting integrations while leaving the old paid configuration in place. Disconnect is idempotent, so an equal-timestamp webhook replay can safely finish an interrupted downgrade.

### 7. DB adapters enforce commercial reference integrity

Repository writes independently verify:

- source SubscriptionItems equal the request's `from_*` snapshot;
- source PlanPrice belongs to the current subscription plan;
- source add-on matches current CRM capacity;
- target PlanPrice belongs to target plan;
- target add-on matches target extra CRM slots;
- keep-integration IDs are non-empty strings, unique and no larger than target capacity;
- one pending change per workspace.

Database CHECK/unique constraints mirror the representable capacity and pending-state rules.

### 8. Billing result UI polls server truth

The payment result page never activates access. It polls CheckoutAttempt status.

Provider redirect URL is recoverable from server checkout state after an app reload; sessionStorage is only an optional convenience cache.

## Consequences

- double-clicks/two browser windows cannot create competing plan changes;
- provider-response/DB crash windows are recoverable;
- downgrade cannot reduce CRM capacity early;
- users keep existing integrations through the paid period;
- destructive CRM changes are retry-safe;
- direct repository calls cannot forge source or target commercial price snapshots;
- Billing Center and payment history remain presentation over server-owned billing state.


### 9. Desktop remains a projection of server billing state

Pricing may be read without billing authority, but workspace billing summary, payment history, checkout status, plan changes, cancellation and resume remain server-authorized through `billing.manage`.

Desktop sends only plan code, billing period, CRM add-on selection and downgrade keep-selection. It never sends trusted totals, proration or paid-state transitions.

The Pricing screen keeps one idempotency key per unresolved commercial selection so a network retry reuses the same backend intent.

### 10. Current and pending commercial state are both visible

Billing Center renders the current persisted plan/price/capacity and any pending target plan/capacity/effective time.

Past-due and grace-period states show recovery messaging instead of offering plan-change actions the backend would reject.

Payment history is read-only evidence from durable Payment rows and provider document URLs. The client does not synthesize receipts or payment success.

### 11. Historical configuration is not erased by catalog changes

Current and pending subscriptions retain exact PlanPrice / CrmAddonPrice references. A hidden or retired public catalog entry must remain explainable in Billing Center through persisted billing identities rather than being inferred from the current offer list.
