# AERA Blueprint Implementation Status

Status: **Canonical implementation ledger**
Updated: 2026-09-30
Blueprint: `docs/product/AERA_PRODUCT_LOGIC_BLUEPRINT_V1.md`

This document answers one question: **what from AERA PRODUCT LOGIC BLUEPRINT v1 exists in code, what is only partial/divergent, and what has not been implemented yet?**

It is intentionally stricter than PR titles. A phase is not marked complete merely because a branch exists.

## Status legend

- **IMPLEMENTED / STATIC** — coherent code exists on the canonical stack and has passed static review, but the global runtime gate is still blocked by runner availability.
- **RECONCILED / GATE BLOCKED** — divergent implementation has been unified structurally, but the mandatory runtime gate has not executed successfully yet.
- **PARTIAL** — some required backend/UI/data-model pieces exist, but the Blueprint phase is incomplete.
- **SALVAGE** — valuable implementation exists on a divergent branch and must be reconciled before that branch can be retired.
- **NOT STARTED** — no coherent implementation of the Blueprint scope exists.
- **LEGACY / SUPERSEDED** — branch/PR is historical and must not be used as current source of truth.

## 0. Repository reality: implemented stack != main

At the time of this audit:

- `feat/product-logic-phase-8-unified` is the current Phase 8 reconciliation head; exact ahead/behind counts are informational only and must not be used as readiness evidence;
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
| Phase 8 | Billing UI + Profile / Security / Company + Team invite foundation | `feat/product-logic-phase-8-unified` | RECONCILED / GATE BLOCKED | Billing/account tracks and Desktop settings routes are unified; migrations are linear through `0018_account_settings`; runner gate has not executed |
| Phase 9 | Team | `feat/product-logic-phase-9-team-reconciled` | PARTIAL | Rebuild target is the exact unified Phase 8 head; invite/list UI exists in Phase 8, while role/status/removal management belongs to Phase 9 |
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
8. `feat/product-logic-phase-8-unified` — current canonical reconciliation head; no merge until the full runtime gate passes

### Do not build new work on these branches

- `feat/product-logic-phase-4-trial` — superseded by `phase-4-trial-v2`
- `feat/product-logic-phase-7-paid-crm` — non-canonical Phase 7 experiment
- `feat/product-logic-phase-7-payments` — non-canonical Phase 7 experiment
- `feat/product-logic-phase-7-payment-provider` — hardening/source branch already reconciled into the final Phase 7 head
- `feat/product-logic-phase-8-billing-ui` — stale/diverged; old PR #15 points here
- `feat/product-logic-phase-8-billing-ui-final` — superseded by reconciled Phase 8
- `feat/product-logic-phase-8-billing-ui-reconciled` — preserved as Billing UI source baseline; do not add new product work
- `feat/product-logic-phase-8-account-settings` — salvage source has been ported into unified Phase 8; preserve until runtime gate confirms the replacement
- `feat/product-logic-phase-9-team` — stale source only; do not continue directly, rebuild/reconcile on the unified Phase 8 baseline

### Preserve until replacement gate passes

- `feat/product-logic-phase-8-billing-ui-reconciled`
- `feat/product-logic-phase-8-account-settings`

Their unique work is now represented on `feat/product-logic-phase-8-unified`. Keep the source branches only as rollback/audit references until the unified head passes the mandatory runtime gate; do not build new product work on them.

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

**Implemented on unified Phase 8 backend**

- Profile (§41): name/locale/timezone update.
- Security (§42): active sessions/revoke plus password change and verified email-change flow.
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

**Unified Phase 8 backend / contracts**

- profile name/locale/timezone update
- verified email-change flow
- password change with other-session revocation
- workspace name/currency/timezone/locale update
- typed API client methods
- persistence tests and account-settings API flow test
- session/device security, billing entry and account disable remain available

**Implemented on unified Phase 8 Desktop**

- `/settings/profile`
- `/settings/security`
- `/settings/company`
- `/settings/team` invite/list/revoke foundation
- server-confirmed profile/workspace mutations refresh the local Desktop projection

**Still gate-blocked**

- runtime execution of the unified migration/typecheck/unit-integration/API/Desktop gate

### Team: §44 / Phase 9

**Implemented as backend foundation on unified Phase 8**

- workspace invite table
- hashed invite token
- invite expiry/acceptance
- member-limit concurrency protection
- email invite delivery
- Team DTOs
- some Team API exists on `phase-8-account-settings`

**Not complete on the Phase 8 boundary**

- Team API/invite acceptance and Desktop `/settings/team` foundation exist
- role/status/removal member management is Phase 9 work
- Phase 9 must be rebuilt on the exact unified Phase 8 head and then pass the runtime gate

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

### A. Phase 8 reconciliation

Billing UI and Account Settings evolved independently. Their unique work is now reconciled on `feat/product-logic-phase-8-unified`.

The replacement contains Phase 7 final, Billing Center/plan changes, Profile/Security/Company backend, Team invitation backend foundation, and one linear migration chain. It remains gate-blocked until a real runner executes the mandatory checks.

### B. Migration number collision

Two divergent Phase 8 tracks both introduced an `0017` migration:

- Billing UI: `0017_subscription_change_requests.sql`
- Account Settings: `0017_account_settings.sql`

Resolved on unified Phase 8 as `0017_subscription_change_requests` → `0018_account_settings`. Journal tags are contiguous and the 0015→0018 snapshot `prevId` chain is coherent. Runtime migration execution on fresh PGlite and real PostgreSQL is still mandatory.

### C. Duplicate ADR numbering

Two ADR-020 files existed on Billing UI reconciled. The duplicate `ADR-020-billing-ui-authority.md` is removed on the architecture-reconciliation branch. The canonical decision is:

- `ADR-020-billing-center-and-subscription-changes.md`

### D. Phase 9 base

`feat/product-logic-phase-9-team` remains a stale historical source and must not receive new work.

The canonical rebuild target is `feat/product-logic-phase-9-team-reconciled`, based on the exact unified Phase 8 head.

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

1. Keep `feat/product-logic-phase-8-unified` as the only current Phase 8 head.
2. Open/maintain its replacement draft PR against Phase 7 final; keep old Phase 8 sources only for audit/rollback.
3. Restore a working runner and execute the mandatory gate on the exact unified head.
4. Do not merge while any gate component is absent, skipped, zero-step, or red.
5. Rebuild/reconcile Phase 9 Team on top of the exact unified Phase 8 head; do not reuse the stale `0018_workspace_invites` migration number.
6. Add role/status/removal member management. No migration is required unless the persisted schema actually changes; any new schema migration must start at `0019+`.
7. Only then start Phase 10 Admin.
8. Phase 11 Notifications follows Admin unless a critical transactional alert must be implemented earlier.
9. Phase 12 is the final production hardening gate.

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
