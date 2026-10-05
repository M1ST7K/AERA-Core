# AERA Blueprint Implementation Status

Status: **Canonical implementation ledger**
Updated: 2026-10-05
Blueprint: `docs/product/AERA_PRODUCT_LOGIC_BLUEPRINT_V1.md`

This document answers one question: **what from AERA PRODUCT LOGIC BLUEPRINT v1 exists in code, what is only partial/divergent, and what has not been implemented yet?**

It is intentionally stricter than PR titles. A phase is not marked complete merely because a branch exists.

## Status legend

- **IMPLEMENTED / STATIC** — coherent code exists on the canonical stack and has passed static review, but the global runtime gate has not successfully executed on the exact merge candidate.
- **RECONCILED / GATE BLOCKED** — divergent implementation has been unified structurally, but the mandatory runtime gate has not executed successfully yet.
- **PARTIAL** — some required backend/UI/data-model pieces exist, but the Blueprint phase is incomplete.
- **SALVAGE** — valuable implementation exists on a divergent branch and must be reconciled before that branch can be retired.
- **NOT STARTED** — no coherent implementation of the Blueprint scope exists.
- **LEGACY / SUPERSEDED** — branch/PR is historical and must not be used as current source of truth.

## 0. Repository reality: implemented stack != main

At the time of this audit:

- `feat/product-logic-phase-11-notifications-reconciled` is the current canonical Blueprint v1 implementation head;
- the Blueprint implementation exists primarily in stacked draft branches and Phase 11 is a strict descendant of Phase 10;
- none of the Phase PRs should be described as already merged/production baseline merely because their code exists;
- PR #23 is the canonical stacked Phase 11 review surface, based on Phase 10 / PR #20;
- the correct wording is **implemented in stack** until the exact stack is runtime-validated and merged in order.

This distinction is mandatory in future status reporting.

## 1. Canonical stacked implementation

| Blueprint phase | Scope                                                              | Canonical branch / PR                                                  | Status                    | Important gaps                                                                                                                                                                                                 |
| --------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 1         | Identity                                                           | `feat/product-logic-phase-1-identity` / PR #4                          | IMPLEMENTED / STATIC      | Production Resend acceptance and Desktop browser PKCE remain; current Desktop password flow is compatibility mode                                                                                              |
| Phase 2         | Workspace / Membership / AuthZ                                     | `feat/product-logic-phase-2-workspace-authz` / PR #5                   | IMPLEMENTED / STATIC      | Runtime validation still blocked                                                                                                                                                                               |
| Phase 3         | Onboarding                                                         | `feat/product-logic-phase-3-onboarding` / PR #6                        | IMPLEMENTED / STATIC      | Runtime validation still blocked                                                                                                                                                                               |
| Phase 4         | Trial                                                              | `feat/product-logic-phase-4-trial-v2` / PR #8                          | IMPLEMENTED / STATIC      | Trial lifecycle/anti-abuse are implemented and Phase 11 now supplies trial-ending notification delivery; exact-stack runtime validation still required                                                         |
| Phase 5         | Billing foundation                                                 | `feat/product-logic-phase-5-billing-foundation` / PR #9                | IMPLEMENTED / STATIC      | No real provider by design                                                                                                                                                                                     |
| Phase 6         | Entitlements                                                       | `feat/product-logic-phase-6-entitlements` / PR #10                     | IMPLEMENTED / STATIC      | Full approved START/BUSINESS/PRO entitlement matrix does not yet exist                                                                                                                                         |
| Phase 7         | Payment Provider core                                              | `feat/product-logic-phase-7-payment-provider-final` / PR #11           | IMPLEMENTED / STATIC      | Real production PSP is intentionally unconfigured; annual runtime billing is not enabled                                                                                                                       |
| Phase 8         | Billing UI + Profile / Security / Company + Team invite foundation | `feat/product-logic-phase-8-unified` / PR #18                          | RECONCILED / GATE BLOCKED | Billing/account tracks and Desktop settings routes are unified; migrations are linear through `0018_account_settings`; runner gate has not executed                                                            |
| Phase 9         | Team                                                               | `feat/product-logic-phase-9-team-reconciled` / PR #19                  | IMPLEMENTED / STATIC      | Atomic invite capacity, role/status/removal management, OWNER/ADMIN authority boundaries, Desktop Team UX and race coverage are implemented; runtime gate has not executed                                     |
| Phase 10        | Admin                                                              | `feat/product-logic-phase-10-admin` / PR #20                           | IMPLEMENTED / STATIC      | Separate platform ADMIN/SUPPORT authority, cross-tenant read models, audited support actions and Desktop operator control plane are implemented; runtime gate has not executed                                  |
| Phase 11        | Notifications                                                      | `feat/product-logic-phase-11-notifications-reconciled` / PR #23        | IMPLEMENTED / STATIC      | Durable notifications/preferences/in-app/email producers and delivery are implemented through `0020_notifications`; exact-head CI/runtime gate has not executed                                               |
| Phase 12        | Hardening                                                          | —                                                                      | PARTIAL                   | Strong targeted tests exist, but no complete security audit, backup/restore test, load test, or end-to-end runtime/release gate                                                                                |

## 2. Branch truth and cleanup rules

### Keep as canonical history

1. `feat/product-logic-phase-1-identity`
2. `feat/product-logic-phase-2-workspace-authz`
3. `feat/product-logic-phase-3-onboarding`
4. `feat/product-logic-phase-4-trial-v2`
5. `feat/product-logic-phase-5-billing-foundation`
6. `feat/product-logic-phase-6-entitlements`
7. `feat/product-logic-phase-7-payment-provider-final`
8. `feat/product-logic-phase-8-unified` — clean canonical Phase 8 head; no merge until the full runtime gate passes
9. `feat/product-logic-phase-9-team-reconciled` — canonical Phase 9 Team head; strict descendant of Phase 8
10. `feat/product-logic-phase-10-admin` — canonical Phase 10 Admin head; strict descendant of Phase 9
11. `feat/product-logic-phase-11-notifications-reconciled` — canonical Phase 11 Notifications head; strict descendant of Phase 10

### Do not build new work on these branches

- `feat/product-logic-phase-4-trial` — superseded by `phase-4-trial-v2`
- `feat/product-logic-phase-7-paid-crm` — non-canonical Phase 7 experiment
- `feat/product-logic-phase-7-payments` — non-canonical Phase 7 experiment
- `feat/product-logic-phase-7-payment-provider` — hardening/source branch already reconciled into the final Phase 7 head
- `feat/product-logic-phase-8-billing-ui` — stale/diverged; old PR #15 points here
- `feat/product-logic-phase-8-billing-ui-final` — superseded by reconciled Phase 8
- `feat/product-logic-phase-8-billing-ui-reconciled` — preserved as Billing UI source baseline; do not add new product work
- `feat/product-logic-phase-8-account-settings` — salvage source has been ported into unified Phase 8; preserve until runtime gate confirms the replacement
- `feat/product-logic-phase-9-team` — stale/superseded Team source; do not continue directly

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

**Implemented**

- trial starts only after first successful real CRM initial sync
- one-time TrialGrant
- anti-abuse across workspaces
- countdown/expiry
- backend trial snapshot
- Phase 11 lifecycle scanner emits deduplicated `TRIAL_ENDING` notifications to users with billing authority
- trial alert respects notification preferences and is deliverable both in-app and by email

**Gate-blocked**

- exact-stack runtime acceptance, including real email-provider acceptance, still has to execute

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

**Implemented on `feat/product-logic-phase-9-team-reconciled`**

- workspace invite persistence with hashed single-use token, expiry and revocation
- atomic team-capacity reservation; active/suspended members plus pending invites count against `team.maxMembers`
- PostgreSQL advisory locking and memory-store parity for concurrent invite creation/acceptance
- same-email pending invitation replacement without consuming an extra seat
- centralized `members.read` / `members.manage` authorization
- immutable OWNER through normal Team management
- ADMIN may manage MEMBER but cannot mutate a peer ADMIN or promote MEMBER → ADMIN
- role change, suspend/restore and member removal
- Team audit events
- Desktop `/settings/team` with permission-aware controls
- API/persistence/race regression coverage
- Phase 11 adds a deduplicated in-app invitation notification for an already-registered invited user after invite persistence succeeds

**Gate-blocked**

- the exact Phase 9 merge candidate has not passed the mandatory runtime gate on a working runner
- no new Phase 9 migration was required; member management reuses the canonical membership/invite schema through `0018_account_settings`

### Notifications: §§46–47 / Phase 11

**Implemented on `feat/product-logic-phase-11-notifications-reconciled`**

- dedicated `@aera/notifications` domain module
- migration `0020_notifications` with durable notification state, delivery state and preferences
- DB-level unique deduplication by `(user_id, dedupe_key)`
- per-user/per-type email and in-app preferences
- mandatory `SECURITY_ALERT` delivery enforced both in domain logic and by a PostgreSQL CHECK constraint
- in-app notification list, unread count, mark-read and mark-all-read flows
- API routes/contracts/client plus bootstrap unread projection
- Desktop notification center and preference controls
- lifecycle scanner producers for:
  - `TRIAL_ENDING`
  - `PAYMENT_FAILED`
  - `SUBSCRIPTION_EXPIRED`
  - `CRM_DISCONNECTED`
  - `CRM_AUTH_REQUIRED`
  - `SYNC_FAILED`
- `INVITATION` in-app producer after successful invite persistence
- `SECURITY_ALERT` producer driven by durable auth audit events for refresh-token reuse, email change, password change/reset and account blocking
- security notification enqueue is best-effort after durable audit/mutation, so notification-provider failure cannot falsify a successful security mutation
- durable email delivery worker with bounded retry/backoff and expiring claims
- unique per-claim lease ownership fences stale overlapping ticks, including reclaim inside the same worker process
- Resend delivery uses a stable provider-side `Idempotency-Key` derived from the notification id to suppress duplicate external sends across retry/reclaim paths
- internal-only action URLs prevent notification-driven open redirects
- memory/PostgreSQL repository parity and notification/API/worker acceptance coverage

**Gate-blocked**

- PR #23 exists as the canonical stacked Phase 11 review surface, but no GitHub Actions workflow run is attached to its current exact head at the time of this ledger update
- real provider acceptance, fresh migration execution and the full repository/Windows gate remain required before Phase 11 is production-ready

### Audit / Admin / Support: §§48–51 / Phase 10

**Implemented on `feat/product-logic-phase-10-admin`**

- append-only workspace and identity audit foundations remain authoritative
- separate Identity-level `platformRole = USER | ADMIN | SUPPORT`; workspace OWNER/ADMIN never implies platform authority
- public registration always creates `platformRole = USER`; no customer API can self-elevate
- migration `0019_platform_admin_role` + snapshot/journal
- guarded `/admin/*` routes: ADMIN and SUPPORT can inspect; mutations require ADMIN
- cross-tenant search by user/email, organization, subscription/provider subscription, payment/provider payment and integration
- secret-safe user detail with memberships, sanitized sessions and identity audit
- organization detail with team, trial, plan/subscription, effective entitlements, integrations, sync jobs/errors, payments, durable payment-webhook failures and workspace audit
- audited ADMIN-only actions with mandatory reason:
  - suspend/resume workspace
  - extend an existing trial
  - issue a temporary MANUAL entitlement
  - recompute effective entitlements
  - retry sync
  - disable an integration through the runtime/vault boundary
  - retry only a stored FAILED normalized payment webhook
- webhook replay never fabricates provider input and cannot replay PROCESSED/foreign/malformed events
- Desktop internal control plane is mounted outside tenant `WorkspaceProvider`, so SUPPORT can inspect customers without customer membership
- SUPPORT is read-only in Desktop and API
- ADR-021 documents platform authority and secret boundaries
- Admin boundary/action tests are included in the explicit API flow; billing unit coverage includes durable failed-webhook replay

**Intentionally deferred / gate-blocked**

- Support impersonation is not faked with customer sessions. A future support-session design must have explicit reason, TTL, visible banner and audit before impersonation exists.
- platform-role provisioning/revocation remains an operational control-plane responsibility; there is intentionally no public self-service elevation endpoint
- the exact Phase 10 head has not passed the mandatory runtime/Windows gate because no runner is currently executing steps

### Cross-cutting platform: §§52–90

**Implemented / strong foundation**

- structured API error envelope with requestId
- domain error codes
- request IDs
- durable job/payment/webhook/notification identities
- idempotency for sync/trial/payments/subscription changes/notifications
- DB concurrency controls / unique constraints / advisory locks / delivery fencing
- workspace-scoped data isolation
- `/v1` API versioning
- backend authorization
- bootstrap aggregation
- rate limiting for auth/payment/tracking
- sync and notification retry models
- `GET /health`

**Partial**

- observability is correlation-friendly but not a complete tracing/metrics platform
- global state machine is distributed across Auth/Bootstrap/Onboarding/Billing rather than represented by one explicit domain machine
- API remains too concentrated in `apps/api/src/app.ts`; package boundaries are good, route composition is not
- audit and Admin UI exist; API route composition is still concentrated in `apps/api/src/app.ts` and should be split by domain after the stacked runtime gate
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

The following scope must not disappear between the stacked phases:

- §41 Profile
- §42 Security settings
- §43 Company Settings
- §45 Desktop Auth / PKCE

Recommended ownership:

- Desktop PKCE closes the remaining Phase 1 identity compatibility gap.
- Profile + Security + Company settings remain owned by unified Phase 8 and must stay intact through later stacked phases.

## 5. Architecture debt that must be cleaned before release

### A. Phase 8 reconciliation

Billing UI and Account Settings evolved independently. Their unique work is reconciled on `feat/product-logic-phase-8-unified`.

The replacement contains Phase 7 final, Billing Center/plan changes, Profile/Security/Company backend, Team invitation backend foundation, and one linear migration chain. It remains gate-blocked until a real runner executes the mandatory checks.

### B. Migration lineage

Two divergent Phase 8 tracks both introduced an `0017` migration:

- Billing UI: `0017_subscription_change_requests.sql`
- Account Settings: `0017_account_settings.sql`

Resolved on unified Phase 8 as `0017_subscription_change_requests` → `0018_account_settings`. Phase 10 owns `0019_platform_admin_role`; Phase 11 owns `0020_notifications`. Journal tags and snapshot ancestry are expected to remain linear through 0020. Runtime migration execution on fresh PGlite and real PostgreSQL is still mandatory.

### C. Duplicate ADR numbering

Two ADR-020 files existed on Billing UI reconciled. The duplicate `ADR-020-billing-ui-authority.md` is removed on the architecture-reconciliation branch. The canonical decision is:

- `ADR-020-billing-center-and-subscription-changes.md`

### D. Canonical Phase 9–11 stack

`feat/product-logic-phase-9-team` remains a stale historical source and must not receive new work.

The canonical product stack is now `feat/product-logic-phase-8-unified` → `feat/product-logic-phase-9-team-reconciled` → `feat/product-logic-phase-10-admin` → `feat/product-logic-phase-11-notifications-reconciled`. Phase 11 is a strict descendant of Phase 10.

### E. API route composition

Domain/package ownership is reasonably modular, but `apps/api/src/app.ts` has become a large route/composition file.

Do not rewrite the backend during hardening. After the stacked runtime gate, extract route registration by domain while preserving existing service/package boundaries:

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

The stacked Phase PRs remain draft because the mandatory exact-head runtime gate has not produced complete executable evidence. PR #23 currently has no associated GitHub Actions workflow run on its exact head.

No phase should be called production-ready until a real runner executes the repository validation gate.

## 6. Immediate reconciliation order

1. Keep `feat/product-logic-phase-8-unified` as the clean canonical Phase 8 head.
2. Keep `feat/product-logic-phase-9-team-reconciled`, `feat/product-logic-phase-10-admin` and `feat/product-logic-phase-11-notifications-reconciled` as the canonical stacked Team → Admin → Notifications line.
3. Do not merge any stacked phase while the runner gate is absent, skipped, zero-step or red.
4. Restore/trigger a working runner and execute the mandatory gate on the exact Phase 11 candidate: fresh migrations `0001 -> 0020` on PGlite and real PostgreSQL; format/lint/typecheck; unit/integration; explicit API flow; connector contracts; Desktop/tracking builds; Rust fmt/clippy/tests; Windows NSIS release.
5. Fix every runtime/type/test failure on the canonical head and rerun until green; static review alone is not release evidence.
6. Start Phase 12 Hardening only from the canonical Phase 11 head and treat existing tests as evidence to inventory, not as proof that the Phase 12 checklist is complete.
7. Phase 12 must close security audit, tenant isolation, payment failure, webhook replay, concurrency, integration-failure, access-control, backup/restore, load and final release-gate evidence.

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
