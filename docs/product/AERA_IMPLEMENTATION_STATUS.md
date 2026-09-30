# AERA Blueprint Implementation Status

Status: **Canonical implementation ledger**
Updated: 2026-09-30
Blueprint: `docs/product/AERA_PRODUCT_LOGIC_BLUEPRINT_V1.md`

This document answers one question: **what from AERA PRODUCT LOGIC BLUEPRINT v1 exists in code, what is only partial/divergent, and what has not been implemented yet?**

It is intentionally stricter than PR titles. A phase is not marked complete merely because a branch exists.

## Status legend

- **IMPLEMENTED / STATIC** — coherent code exists on the canonical stack and has passed static review, but the global runtime gate is still blocked by GitHub Actions runner availability.
- **PARTIAL** — some required backend/UI/data-model pieces exist, but the Blueprint phase is incomplete.
- **SALVAGE** — valuable implementation exists on a divergent branch and must be reconciled before that branch can be retired.
- **NOT STARTED** — no coherent implementation of the Blueprint scope exists.
- **LEGACY / SUPERSEDED** — branch/PR is historical and must not be used as current source of truth.

## 0. Repository reality: implemented stack != main

At the time of this audit:

- `feat/product-logic-phase-8-billing-ui-reconciled` is **459 commits ahead of `main` and 0 behind**;
- the Blueprint implementation therefore exists primarily in stacked draft branches;
- none of the Phase 1–8 PRs should be described as already merged/production baseline merely because their code exists;
- the correct wording is **implemented in stack** until the stack is runtime-validated and merged in order.

This distinction is mandatory in future status reporting.

## 1. Canonical stacked implementation

| Blueprint phase | Scope | Canonical branch / PR | Status | Important gaps |
|---|---|---|---|---|
| Phase 1 | Identity | `feat/product-logic-phase-1-identity` / PR #4 | IMPLEMENTED / STATIC | Production Resend acceptance and Desktop browser PKCE remain; current Desktop password flow is compatibility mode |
| Phase 2 | Workspace / Membership / AuthZ | `feat/product-logic-phase-2-workspace-authz` / PR #5 | IMPLEMENTED / STATIC | Runtime validation still blocked |
| Phase 3 | Onboarding | `feat/product-logic-phase-3-onboarding` / PR #6 | IMPLEMENTED / STATIC | Runtime validation still blocked |
| Phase 4 | Trial | `feat/product-logic-phase-4-trial-v2` / PR #8 | PARTIAL | Trial lifecycle/anti-abuse complete; Blueprint phase also lists trial notifications, which are not implemented |
| Phase 5 | Billing foundation | `feat/product-logic-phase-5-billing-foundation` / PR #9 | IMPLEMENTED / STATIC | No real provider by design |
| Phase 6 | Entitlements | `feat/product-logic-phase-6-entitlements` / PR #10 | IMPLEMENTED / STATIC | Full approved START/BUSINESS/PRO entitlement matrix does not yet exist |
| Phase 7 | Payment Provider core | `feat/product-logic-phase-7-payment-provider-final` / PR #11 | IMPLEMENTED / STATIC | Real production PSP is intentionally unconfigured; annual runtime billing is not enabled |
| Phase 8 | Billing UI | `feat/product-logic-phase-8-billing-ui-reconciled` | IMPLEMENTED / STATIC, NEEDS PR RECONCILIATION | Old PR #15 points to divergent `phase-8-billing-ui`; reconciled branch must replace it |
| Phase 8 parallel track | Profile / Company / Team backend | `feat/product-logic-phase-8-account-settings` | SALVAGE | Divergent from Billing UI; contains important account/team backend not present in reconciled Billing UI |
| Phase 9 | Team | `feat/product-logic-phase-9-team` | PARTIAL / STALE | Built from stale Phase 8 line; DB invite lifecycle exists, but this branch lacks complete Team API/Desktop UI and is behind reconciled Phase 8 |
| Phase 10 | Admin | — | NOT STARTED | No admin API/panel/support actions |
| Phase 11 | Notifications | — | NOT STARTED | Auth/invite email delivery is not a notification subsystem; no preferences/in-app notification model |
| Phase 12 | Hardening | — | PARTIAL | Strong targeted tests exist, but no complete security audit, backup/restore test, load test, end-to-end runtime gate |

## 2. Branch truth and cleanup rules

### Keep as canonical history

1. `feat/product-logic-phase-1-identity`
2. `feat/product-logic-phase-2-workspace-authz`
3. `feat/product-logic-phase-3-onboarding`
4. `feat/product-logic-phase-4-trial-v2`
5. `feat/product-logic-phase-5-billing-foundation`
6. `feat/product-logic-phase-6-entitlements`
7. `feat/product-logic-phase-7-payment-provider-final`
8. `feat/product-logic-phase-8-billing-ui-reconciled` until the unified Phase 8 baseline is produced

### Do not build new work on these branches

- `feat/product-logic-phase-4-trial` — superseded by `phase-4-trial-v2`
- `feat/product-logic-phase-7-paid-crm` — non-canonical Phase 7 experiment
- `feat/product-logic-phase-7-payments` — non-canonical Phase 7 experiment
- `feat/product-logic-phase-7-payment-provider` — hardening/source branch already reconciled into the final Phase 7 head
- `feat/product-logic-phase-8-billing-ui` — stale/diverged; old PR #15 points here
- `feat/product-logic-phase-8-billing-ui-final` — superseded by reconciled Phase 8
- `feat/product-logic-phase-9-team` — do not continue until rebuilt/reconciled on the unified Phase 8 baseline

### Preserve for salvage before retirement

- `feat/product-logic-phase-8-account-settings`

It contains unique work for:

- profile update;
- user locale/timezone;
- email change + verification;
- password change;
- company/workspace name/currency/timezone/locale;
- workspace invite persistence;
- Team API/invite acceptance/delivery;
- related tests.

This code must be reconciled into the canonical line before this branch can be deleted.

## 3. What exists today by Blueprint section

### Identity and account: §§1–10

**Implemented / mostly implemented**

- User lifecycle (ACTIVE / BLOCKED / DELETED)
- registration
- email verification
- login
- rotating sessions / refresh reuse detection
- password reset
- device/session listing and targeted revoke
- workspace creation
- verified-email backend guards

**Partial / divergent**

- Profile (§41) exists as backend work on `phase-8-account-settings`, not on canonical Billing UI baseline.
- Security (§42) is functionally partial: active sessions/revoke UI exists in current Settings; password change backend exists only on account-settings branch.
- Desktop Auth PKCE (§45) is still explicitly pending from Phase 1.

### Workspace / membership / authorization: §§2–3, 10, 57, 62–63, 70

**Implemented**

- Workspace is the Organization aggregate
- multiple memberships per user
- owner/admin/member permission matrix
- active/suspended/deleted workspace lifecycle
- tenant-scoped repositories
- deterministic bootstrap workspace selection
- centralized backend permission checks
- `GET /bootstrap`
- strong workspace-scoped data ownership/isolation

### Onboarding / integrations / sync: §§11–12, 19–22, 65, 75–76, 78

**Implemented core**

- backend-owned onboarding state
- CRM selector/connection/mapping/status/initial sync flow
- durable sync jobs
- async worker model
- connection credentials encrypted at rest
- retries/leases/dead-letter behavior
- concurrency protection for sync
- onboarding recovery from durable evidence

**Partial**

- CRM state machine exists through current connection health/runtime model, but not every Blueprint edge-case has a dedicated acceptance test.
- Background progress UX exists but still needs final full-device runtime acceptance.

### Trial: §§13–14

**Implemented core**

- trial starts only after first successful real CRM initial sync
- one-time TrialGrant
- anti-abuse across workspaces
- countdown/expiry
- backend trial snapshot

**Missing from Phase 4 definition**

- trial ending/expiry notification delivery

### Pricing / subscription / slots: §§15–18

**Implemented**

- backend-owned monthly START/BUSINESS/PRO prices
- versioned PlanPrice
- Subscription lifecycle storage
- SubscriptionItems
- IntegrationSlots
- CRM connection != CRM paid slot
- concrete price references preserved historically

**Not canonical yet**

- annual runtime billing remains intentionally disabled in the canonical Phase 7/8 line

### Payments: §§23–28, 32–40, 77, 80

**Implemented core**

- backend-owned quote
- checkout attempts
- Idempotency-Key
- one open checkout per workspace
- provider adapter boundary
- signed webhook normalization
- durable webhook events
- webhook replay/idempotency
- Payment and PaymentAttempt
- provider lifecycle watermark
- renewal success/failure
- PAST_DUE / GRACE_PERIOD / EXPIRED
- cancel at period end
- resume
- refund state
- payment history
- Billing Center
- checkout-result polling
- durable subscription change requests
- provider-authoritative upgrade/downgrade
- next-period downgrade safety
- CRM keep-selection when reducing capacity

**Missing / intentionally deferred**

- actual production PSP credentials/adapter
- annual billing runtime
- chargeback-specific state/flow

### Entitlements: §§29–31, 81

**Implemented core**

- EntitlementGrant
- PLAN / ADDON / TRIAL / PROMOTION / MANUAL / ENTERPRISE_AGREEMENT sources
- centralized resolver
- `can()` / `limit()`
- backend guards
- Desktop accessMode projection
- FULL / READ_ONLY / BLOCKED
- effective CRM limits
- migration fallback for legacy workspace fields

**Partial**

- no approved complete START/BUSINESS/PRO feature matrix for history/API/AI/advanced analytics/team limits
- explicit `ENTITLEMENTS_CHANGED` event bus is not implemented

### Account settings: §§41–43

**Current canonical Billing UI baseline**

- session/device security UI
- workspace expected-source preference
- billing entry
- account disable flow

**SALVAGE from `phase-8-account-settings`**

- profile name/locale/timezone update
- email-change verification
- password change
- workspace name/currency/timezone/locale update

**Still missing**

- coherent Desktop routes/pages for `/settings/profile`, `/settings/security`, `/settings/company`
- unified API/UI tests after reconciliation

### Team: §44 / Phase 9

**Implemented on divergent branches**

- workspace invite table
- hashed invite token
- invite expiry/acceptance
- member-limit concurrency protection
- email invite delivery
- Team DTOs
- some Team API exists on `phase-8-account-settings`

**Not complete on canonical line**

- no reconciled Team API on top of canonical Billing UI
- no Desktop `/settings/team` page
- role/member management UX incomplete
- Phase 9 branch is stale and must be rebuilt/reconciled

### Notifications: §§46–47 / Phase 11

**NOT STARTED as a module**

Existing auth verification/password-reset/invite emails are point-to-point delivery adapters, not the Blueprint notification subsystem.

Missing:

- notification entity/module
- notification preferences
- in-app notifications
- billing alerts
- integration alerts
- security alerts
- trial alerts

### Audit / Admin / Support: §§48–51 / Phase 10

**Audit foundation exists**

- append-only `audit_log`
- auth/security/trial/integration audit usage

**Admin and support are NOT STARTED**

- no Admin routes/panel
- no support mode
- no admin entitlement grant UI
- no webhook/sync retry admin controls

### Cross-cutting platform: §§52–90

**Implemented / strong foundation**

- structured API error envelope with requestId
- domain error codes
- request IDs
- durable job/payment/webhook identities
- idempotency for sync/trial/payments/subscription changes
- DB concurrency controls / unique constraints / advisory locks
- workspace-scoped data isolation
- `/v1` API versioning
- backend authorization
- bootstrap aggregation
- rate limiting for auth/payment/tracking
- sync retry model
- `GET /health`

**Partial**

- observability is correlation-friendly but not a complete tracing/metrics platform
- global state machine is distributed across Auth/Bootstrap/Onboarding/Billing rather than represented by one explicit domain machine
- API remains too concentrated in `apps/api/src/app.ts`; package boundaries are good, route composition is not
- audit exists, but there is no audit/admin UI
- soft-delete status exists for workspace, but Delete Workspace workflow is not implemented
- health is a single endpoint, not Blueprint `/health/live` + `/health/ready` dependency diagnostics
- user-facing empty/loading/background states exist in places, but have not received a Blueprint-wide acceptance pass

**Not started**

- dedicated internal domain event system / outbox
- data-retention workflow
- Delete Workspace + reauthentication workflow
- Feature Flags
- staged feature rollout
- complete product analytics event taxonomy/funnel instrumentation
- Desktop version check `/app-config`
- maintenance mode

## 4. Orphaned Blueprint scope that is not cleanly assigned by Implementation Phases 1–12

The Blueprint implementation-phase list does not explicitly schedule all earlier sections.

The following scope must not disappear between Phase 8 and Phase 10:

- §41 Profile
- §42 Security settings
- §43 Company Settings
- §45 Desktop Auth / PKCE

Recommended ownership:

- Desktop PKCE closes the remaining Phase 1 identity compatibility gap.
- Profile + Security + Company settings are reconciled together with Phase 8 before Phase 9 is declared complete.

## 5. Architecture debt that must be cleaned before new Phase work

### A. Divergent Phase 8 branches

Billing UI and Account Settings evolved independently.

**Required action:** produce one unified Phase 8 baseline containing:

- Phase 7 final;
- Billing Center / plan changes;
- Profile / Security / Company backend;
- Team invitation backend foundation;
- one migration chain with no conflicting `0017` meanings.

### B. Migration number collision

Two divergent Phase 8 tracks both introduced an `0017` migration:

- Billing UI: `0017_subscription_change_requests.sql`
- Account Settings: `0017_account_settings.sql`

These cannot simply be merged. The unified branch must renumber/rebuild the migration chain and snapshots deterministically.

### C. Duplicate ADR numbering

Two ADR-020 files existed on Billing UI reconciled. The duplicate `ADR-020-billing-ui-authority.md` is removed on the architecture-reconciliation branch. The canonical decision is:

- `ADR-020-billing-center-and-subscription-changes.md`

### D. Stale Phase 9 base

`feat/product-logic-phase-9-team` is not based on the reconciled Phase 8 line.

Do not continue Phase 9 there.

### E. API route composition

Domain/package ownership is reasonably modular, but `apps/api/src/app.ts` has become a large route/composition file.

Do not rewrite the backend. After the branch reconciliation, extract route registration by domain while preserving existing service/package boundaries:

- auth
- account
- workspace
- onboarding
- billing
- integrations
- analytics
- team
- notifications
- admin

### F. Runtime validation debt

All Phase PRs remain draft because GitHub Actions jobs have repeatedly been created without executable runner steps.

No phase should be called production-ready until a real runner executes the repository validation gate.

## 6. Immediate reconciliation order

1. Keep `feat/product-logic-phase-8-billing-ui-reconciled` as the temporary code baseline.
2. Preserve and port unique Account Settings work.
3. Resolve the conflicting `0017` migrations into one linear chain.
4. Produce a unified Phase 8 branch.
5. Replace stale PR #15 with a PR from the unified branch.
6. Rebuild/reconcile Phase 9 Team on top of unified Phase 8.
7. Add missing Team API/UI and member management.
8. Only then start Phase 10 Admin.
9. Phase 11 Notifications follows Admin unless a critical transactional alert must be implemented earlier.
10. Phase 12 is the final production hardening gate.

## 7. Definition of DONE for future phases

A phase is DONE only when all are true:

1. Blueprint scope is explicitly mapped.
2. Domain model is authoritative.
3. DB migration + snapshot + journal are linear.
4. Memory and PostgreSQL adapters agree.
5. API contracts/client agree.
6. Desktop/Web UI does not duplicate backend business logic.
7. Backend authorization/entitlement checks exist.
8. Concurrency/idempotency edge cases are tested.
9. ADR exists for any Blueprint deviation.
10. This status ledger is updated.
11. Static audit is clean.
12. Real runtime/CI gate has executed successfully.

Until item 12 is true, status is **IMPLEMENTED / STATIC**, never production-ready.
