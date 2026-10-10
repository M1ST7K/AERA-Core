# AERA Blueprint Implementation Status

Status: **Canonical implementation ledger**
Updated: 2026-10-05
Blueprint: `docs/product/AERA_PRODUCT_LOGIC_BLUEPRINT_V1.md`

This document answers one question: **what from AERA PRODUCT LOGIC BLUEPRINT v1 exists in code, what remains partial, and what still blocks a production-ready release?**

A branch, PR, migration or test file is not runtime evidence by itself. The exact release candidate must execute the required gate successfully.

## Status legend

- **IMPLEMENTED / STATIC** — coherent implementation exists and has passed static review, but the exact candidate has not successfully executed the complete runtime gate.
- **RECONCILED / GATE BLOCKED** — divergent work is structurally unified, but release evidence is blocked or incomplete.
- **PARTIAL** — required implementation or migration/release evidence is still incomplete.
- **SALVAGE** — useful work exists only on a divergent source branch and must be reconciled.
- **NOT STARTED** — no coherent implementation exists.
- **LEGACY / SUPERSEDED** — historical branch/PR; do not build new product work on it.

## 0. Repository reality: implemented stack != main

At the time of this ledger update:

- `feat/product-logic-phase-12-hardening` / PR #24 is the current canonical Blueprint v1 implementation head;
- Phase 12 is a strict descendant of canonical Phase 11 / PR #23;
- the canonical stack remains a set of stacked draft PRs and must be merged in order only after the exact final candidate passes the release gate;
- GitHub Actions currently creates jobs but does not acquire a runner (`steps=[]`, `runner_id=0`), so red zero-step runs are infrastructure evidence, not executed test evidence;
- the correct wording remains **implemented in stack / gate blocked**, not production baseline.

## 1. Canonical stacked implementation

| Phase | Scope | Canonical branch / PR | Status | Current gap |
| --- | --- | --- | --- | --- |
| 1 | Identity | `feat/product-logic-phase-1-identity` / PR #4 | IMPLEMENTED / STATIC | Real transactional-email acceptance remains; Desktop PKCE gap is closed later on Phase 12 |
| 2 | Workspace / Membership / AuthZ | `feat/product-logic-phase-2-workspace-authz` / PR #5 | IMPLEMENTED / STATIC | Exact-stack runtime validation blocked |
| 3 | Onboarding | `feat/product-logic-phase-3-onboarding` / PR #6 | IMPLEMENTED / STATIC | Exact-stack runtime validation blocked |
| 4 | Trial | `feat/product-logic-phase-4-trial-v2` / PR #8 | IMPLEMENTED / STATIC | Runtime/provider acceptance blocked |
| 5 | Billing foundation | `feat/product-logic-phase-5-billing-foundation` / PR #9 | IMPLEMENTED / STATIC | Production PSP intentionally absent |
| 6 | Entitlements | `feat/product-logic-phase-6-entitlements` / PR #10 | IMPLEMENTED / STATIC | Complete approved plan feature matrix still pending product decision |
| 7 | Payment Provider core | `feat/product-logic-phase-7-payment-provider-final` / PR #11 | IMPLEMENTED / STATIC | Production PSP + annual runtime billing intentionally not enabled |
| 8 | Billing UI + Profile / Security / Company | `feat/product-logic-phase-8-unified` / PR #18 | RECONCILED / GATE BLOCKED | Unified migrations/UI/backend exist; runtime gate blocked |
| 9 | Team | `feat/product-logic-phase-9-team-reconciled` / PR #19 | IMPLEMENTED / STATIC | Runtime gate blocked |
| 10 | Admin / Support | `feat/product-logic-phase-10-admin` / PR #20 | IMPLEMENTED / STATIC | Runtime gate blocked |
| 11 | Notifications | `feat/product-logic-phase-11-notifications-reconciled` / PR #23 | IMPLEMENTED / STATIC | Runtime/provider acceptance blocked |
| 12 | Hardening + Desktop PKCE closure | `feat/product-logic-phase-12-hardening` / PR #24 | PARTIAL / GATE BLOCKED | `0021_snapshot.json` missing; Actions runner does not start; external provider/production acceptance remains |

## 2. Canonical branch lineage

Keep as canonical history:

1. `feat/product-logic-phase-1-identity`
2. `feat/product-logic-phase-2-workspace-authz`
3. `feat/product-logic-phase-3-onboarding`
4. `feat/product-logic-phase-4-trial-v2`
5. `feat/product-logic-phase-5-billing-foundation`
6. `feat/product-logic-phase-6-entitlements`
7. `feat/product-logic-phase-7-payment-provider-final`
8. `feat/product-logic-phase-8-unified`
9. `feat/product-logic-phase-9-team-reconciled`
10. `feat/product-logic-phase-10-admin`
11. `feat/product-logic-phase-11-notifications-reconciled`
12. `feat/product-logic-phase-12-hardening`

Do not build new work on superseded branches:

- `feat/product-logic-phase-4-trial`
- `feat/product-logic-phase-7-paid-crm`
- `feat/product-logic-phase-7-payments`
- `feat/product-logic-phase-7-payment-provider`
- `feat/product-logic-phase-8-billing-ui`
- `feat/product-logic-phase-8-billing-ui-final`
- `feat/product-logic-phase-8-billing-ui-reconciled`
- `feat/product-logic-phase-8-account-settings`
- `feat/product-logic-phase-9-team`

Preserve Phase 8 source branches only as audit/rollback references until the unified stack has passed the final gate.

## 3. Blueprint coverage by domain

### Identity / account: §§1–10

Implemented:

- ACTIVE / BLOCKED / DELETED user lifecycle;
- registration, email verification, login and password reset;
- rotating sessions with refresh replay detection;
- device/session listing and targeted revoke;
- verified-email backend guards;
- profile, password and verified email-change flows;
- mandatory security audit/notification hooks.

Runtime gap:

- real transactional email-provider acceptance remains required.

### Workspace / membership / authorization: §§2–3, 10, 57, 62–63, 70

Implemented:

- Organization/Workspace aggregate;
- multiple memberships per user;
- owner/admin/member permission matrix;
- active/suspended/deleted workspace lifecycle;
- workspace-bound repositories;
- deterministic bootstrap workspace selection;
- centralized backend permission checks;
- `GET /bootstrap`;
- fail-closed foreign workspace semantics.

Phase 12 adds a cross-tenant negative matrix using two ordinary users and two independent workspaces across analytics, integrations, billing, team, entitlements and mutation surfaces.

### Onboarding / integrations / sync: §§11–12, 19–22, 65, 75–76, 78

Implemented core:

- backend-owned onboarding state;
- CRM select/connect/map/status/initial-sync flow;
- encrypted connection credentials;
- durable sync jobs;
- async worker model;
- retry/dead-letter behavior;
- lease fencing and concurrent-sync protection;
- onboarding recovery from durable evidence.

Partial:

- not every connector/state-machine edge has dedicated acceptance coverage;
- full-device/background UX still needs final runtime acceptance.

### Trial: §§13–14

Implemented:

- trial starts only after first successful real CRM initial sync;
- one-time TrialGrant and cross-workspace anti-abuse;
- countdown/expiry snapshot;
- Phase 11 emits deduplicated `TRIAL_ENDING` notifications with user preferences.

### Pricing / subscription / slots: §§15–18

Implemented:

- backend-owned monthly START/BUSINESS/PRO prices;
- versioned PlanPrice;
- Subscription lifecycle;
- SubscriptionItems and IntegrationSlots;
- CRM connection separated from paid CRM-slot entitlement;
- historical concrete price references.

Deferred:

- annual runtime billing remains intentionally disabled.

### Payments: §§23–28, 32–40, 77, 80

Implemented core:

- backend-owned quote/amount/currency;
- checkout attempts and Idempotency-Key;
- one open checkout per workspace;
- payment provider boundary;
- signed normalized webhooks;
- durable webhook events and replay/idempotency;
- Payment + PaymentAttempt;
- provider lifecycle watermark;
- renewal success/failure;
- PAST_DUE / GRACE_PERIOD / EXPIRED;
- cancel/resume/refund/payment history;
- Billing Center and checkout-result polling;
- durable upgrade/downgrade requests;
- next-period downgrade safety;
- CRM keep-selection when reducing capacity.

Hardening coverage includes duplicate/concurrent webhook processing, amount mismatch, late-failure ordering and checkout recovery.

Deferred:

- production PSP credentials/adapter;
- annual runtime billing;
- chargeback-specific flow.

### Entitlements: §§29–31, 81

Implemented core:

- EntitlementGrant;
- PLAN / ADDON / TRIAL / PROMOTION / MANUAL / ENTERPRISE_AGREEMENT sources;
- centralized resolver;
- `can()` / `limit()` and backend guards;
- FULL / READ_ONLY / BLOCKED projection;
- effective CRM limits;
- migration fallback for legacy workspace fields.

Partial:

- complete START/BUSINESS/PRO feature matrix is not yet product-approved;
- generic `ENTITLEMENTS_CHANGED` event bus is not implemented.

### Account settings: §§41–43

Implemented:

- `/settings/profile`;
- `/settings/security`;
- `/settings/company`;
- name/locale/timezone and workspace company settings;
- password change, session revoke and verified email change;
- typed API client methods;
- server-confirmed mutations refresh Desktop state.

### Team: §44 / Phase 9

Implemented:

- hashed single-use invitations with expiry/revocation;
- atomic team-capacity reservation;
- pending invites count against team capacity;
- same-email pending replacement without double capacity consumption;
- PostgreSQL advisory locking + memory parity;
- `members.read` / `members.manage` authorization;
- immutable OWNER;
- ADMIN cannot mutate peer ADMIN or promote MEMBER → ADMIN;
- role change, suspend/restore and removal;
- Team audit events and Desktop Team UX;
- invitation notification integration from Phase 11.

### Desktop Auth: §45

Implemented on Phase 12:

- native Desktop opens the system browser for sign-in;
- official Desktop release no longer renders email/password fields in the WebView;
- browser verifies email/password and receives no AERA session cookie;
- S256 PKCE verifier remains in Desktop memory;
- strict loopback redirect: `http://127.0.0.1:<ephemeral-port>/callback` only;
- authorization code plaintext returns only over loopback and is stored server-side only as SHA-256 hash;
- code TTL is two minutes and is bound to exact PKCE challenge + exact redirect URI;
- PostgreSQL consume is atomic and one-time;
- wrong verifier/redirect does not consume the legitimate code;
- replay is rejected;
- native callback validates loopback peer, state and code shape;
- refresh token remains in Windows Credential Manager; access token remains memory-only;
- API, auth-domain and DB concurrency acceptance tests are included in the explicit Blueprint API flow.

Gate-blocked:

- migration `0021_desktop_auth_pkce.sql` and journal entry exist, but canonical Drizzle `0021_snapshot.json` is still missing;
- native/Windows and TypeScript runtime gates have not executed because Actions does not acquire a runner.

### Notifications: §§46–47 / Phase 11

Implemented:

- dedicated notifications domain;
- migration `0020_notifications`;
- DB dedupe `(user_id, dedupe_key)`;
- per-user/per-type in-app/email preferences;
- mandatory security alerts enforced in domain + DB;
- inbox/unread/mark-read/preferences API + Desktop UI;
- lifecycle producers for trial ending, payment failure, subscription expiry, CRM disconnected/auth-required and sync failure;
- invitation and security-alert producers;
- bounded retry/backoff email delivery;
- unique per-claim lease ownership fences stale overlapping ticks;
- stable provider idempotency key per notification;
- internal-only action URLs prevent notification open redirects.

### Audit / Admin / Support: §§48–51 / Phase 10

Implemented:

- append-only workspace and identity audit;
- independent platformRole USER / ADMIN / SUPPORT;
- customer Workspace OWNER/ADMIN never implies platform authority;
- public flows cannot self-elevate;
- cross-tenant operator search/detail models;
- secret-safe sessions/integration/admin projections;
- ADMIN-only audited support actions with mandatory reason;
- SUPPORT read-only enforcement;
- stored failed-webhook replay without fabricated provider input;
- operator Desktop control plane outside tenant WorkspaceProvider.

Intentionally absent:

- support impersonation. It requires a separately designed reason + TTL + visible banner + audit model before it may exist.

### Cross-cutting platform: §§52–90

Implemented / strong foundation:

- structured API error envelope + requestId;
- domain error codes;
- durable job/payment/webhook/notification identities;
- idempotency for critical operations;
- DB constraints, advisory locks and lease fencing;
- workspace data ownership;
- `/v1` API versioning;
- backend authorization;
- bootstrap aggregation;
- auth/payment/tracking rate limiting;
- sync and notification retry models;
- `GET /health`;
- Phase 12 backup/restore, load-smoke, tenant-isolation and security review gates.

Partial / architectural debt:

- observability is correlation-friendly but not a complete tracing/metrics platform;
- global product state remains distributed across domain modules rather than one explicit machine;
- `apps/api/src/app.ts` remains too concentrated;
- Delete Workspace + reauthentication workflow is not implemented;
- health is not yet split into `/health/live` + `/health/ready` dependency diagnostics;
- full product-wide loading/empty/background-state acceptance is still pending.

Not started / deferred beyond current Blueprint implementation stack:

- general domain event/outbox system;
- data-retention workflow;
- Feature Flags and staged rollout infrastructure;
- complete product analytics event taxonomy/funnel instrumentation;
- Desktop `/app-config` version check;
- maintenance mode.

## 4. Migration lineage

Canonical migration line:

- `0017_subscription_change_requests`
- `0018_account_settings`
- `0019_platform_admin_role`
- `0020_notifications`
- `0021_desktop_auth_pkce`

Phase 8's historical duplicate `0017` branches were reconciled on `feat/product-logic-phase-8-unified`.

Current blocker: `0021_desktop_auth_pkce.sql` and journal entry exist, but `packages/db/migrations/meta/0021_snapshot.json` is missing. `tooling/ci/repository.test.mjs` now enforces journal ↔ SQL ↔ snapshot parity and will fail closed until the canonical Drizzle snapshot is generated.

The snapshot must be produced by the repository's canonical Drizzle toolchain. Do not fabricate it manually.

## 5. Phase 12 hardening evidence

Implemented executable gates / acceptance coverage:

- security/resilience threat-control audit;
- cross-tenant negative API matrix;
- payment failure and webhook replay suites;
- real-PostgreSQL race suite hooks;
- sync/team/notification/Desktop-auth concurrency protections;
- connector failure/auth-expiry coverage;
- PostgreSQL `pg_dump` → fresh DB → `pg_restore` verification;
- authenticated HTTP load smoke with concurrency + p95 threshold;
- repository migration metadata parity check;
- Desktop PKCE API + DB race acceptance;
- Rust fmt/clippy/test gate;
- Desktop/tracking build + secret-pattern scan.

Runtime evidence status:

- no complete exact-head gate has executed;
- Actions run #1536 on commit `54770cc1d507115a878adb3369d410c0e398f7ee` created both expected jobs but both completed with `steps=[]`, `runner_id=0`, and no runner name;
- therefore no migration, repository check, format, lint, typecheck, unit/integration, API-flow, load, build or Rust command actually ran in that workflow.

See `docs/security/phase-12-hardening-audit.md` for the detailed threat/control ledger.

## 6. Architecture debt before release

### A. API route composition

Do not rewrite the backend during release hardening. After the stacked runtime gate, split `apps/api/src/app.ts` registration by domain while preserving package/service boundaries:

- auth;
- account;
- workspace;
- onboarding;
- billing;
- integrations;
- analytics;
- team;
- notifications;
- admin.

Desktop PKCE routes are already isolated in `apps/api/src/desktop-auth.ts` and are a useful pattern for later extraction.

### B. Provider acceptance

Static/provider-neutral code does not replace real provider acceptance. Before production launch:

- transactional email must be accepted against the real configured provider;
- the payment provider must pass sandbox/production-contract acceptance once intentionally enabled;
- webhook delivery/replay must be verified against actual provider semantics.

### C. Operational release controls

Before production-ready status:

- define production backup schedule, retention, off-host storage, encryption, RPO/RTO and restore-drill owner;
- run capacity tests against representative staging data, not only deterministic CI smoke;
- execute Windows NSIS release build and smoke the actual signed/release artifact.

## 7. Immediate reconciliation order

1. Keep PR #24 / `feat/product-logic-phase-12-hardening` as the canonical Blueprint v1 head.
2. Generate canonical `0021_snapshot.json` with the repository Drizzle toolchain so journal ↔ SQL ↔ snapshot parity is restored.
3. Restore GitHub Actions runner execution; a zero-step job is a failed gate and must never be treated as test evidence.
4. Execute the exact-head repository/deploy-contract, format, lint, typecheck and migration gates.
5. Execute fresh migrations `0001 -> 0021` on PGlite and real PostgreSQL.
6. Execute full unit/integration suites, real-PG races and explicit Blueprint API flow including Desktop PKCE + tenant isolation.
7. Execute backup/restore, authenticated load smoke and connector contracts.
8. Execute Desktop/tracking builds, Rust fmt/clippy/tests and Windows NSIS release gate.
9. Fix every real runtime/type/test/build failure on the canonical head and rerun until green.
10. Perform real provider and production/staging acceptance; only then consider the stacked v1 line production-ready and merge in order.

## 8. Definition of DONE

A phase is DONE only when all are true:

1. Blueprint scope is explicitly mapped.
2. Domain model is authoritative.
3. DB migration + snapshot + journal are linear.
4. Memory and PostgreSQL adapters agree.
5. API contracts/client agree.
6. Desktop/Web UI does not duplicate backend business logic.
7. Backend authorization/entitlement checks exist.
8. Concurrency/idempotency edge cases are tested.
9. ADR exists for any material Blueprint deviation.
10. This status ledger is current.
11. Static audit is clean.
12. Real runtime/CI gate has executed successfully on the exact candidate.

Until all twelve are true, the final Blueprint v1 stack is **not production-ready**.
