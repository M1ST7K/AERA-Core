# AERA reconciliation status

Status: **canonical implementation/reconciliation ledger**  
Updated: **2026-10-11**

This file records which repository line is authoritative and prevents old stacked Blueprint histories from being merged back into production after their useful behavior has been selectively rebuilt on current `main`.

## 1. Canonical source of truth

- `main` is the only deployable core branch.
- `M1ST7K/AERA-Website:main` is the only deployable website branch.
- Legacy Blueprint branches/PRs are historical salvage sources only.
- New product work branches from current `main`.
- Production readiness is proven by executed gates and health/schema smoke, never by a zero-step CI run.

## 2. Production/runtime snapshot

Verified functional Core production after Stage 2A:

- API/worker runtime SHA: `123ea488e25c02b8a20752d31f75ac5ea27188c1`
- PostgreSQL migration count: **17**, through `0016_billing_authority_foundation.sql`
- Website: `267444209c8285f6d4cd0a67670c82d13b5d7a36`
- Core health: `https://api.aera-platform.ru/v1/health`
- Website health: `https://aera-platform.ru/api/health`

Stage 2A production smoke confirmed:

- API and worker healthy on the Stage 2A image;
- public health reports exact merge/deployed SHA `123ea488e25c02b8a20752d31f75ac5ea27188c1`;
- production DB has 17 migrations;
- billing catalog contains START/BUSINESS/PRO at 2,990 / 6,990 / 14,990 RUB monthly;
- `integration_slot_prices` has 0 rows because no commercial slot amount has been approved;
- all 9 billing tables exist;
- `provider_payment_id` is NOT NULL;
- integration slot price schema uses `unit_slots`;
- checkout check constraints enforce base-only quantity 0 and priced paid-slot selection;
- immediately after the foundation deploy, checkout/payment/webhook journal counts were all 0;
- rollback image `aera-app:rollback-pre-0016-20261011T200132Z` is retained;
- compressed pre-0016 DB backup `/home/aera-deploy/backups/aera-pre-0016-20261011T200132Z.dump` is retained, SHA256 `1b6d816e524e8ab20ee3e1e2509ecc75aba1300f1a6317509b1caa48b5b8ee76`;
- temporary Stage 2A gate directory was removed after deploy.

`main` may later move ahead through documentation-only or unreleased work. Deployment must always be established from runtime SHA + schema evidence, not branch position alone.

## 3. Reconciliations / authority slices completed

Current-main production-safe authority slices include:

- PR #39 — required integration catalog and marketing ingestion.
- PR #41 — integration production hardening.
- PR #40 + #45 — registration consent evidence and strict-TypeScript fixes.
- PR #46 — account session listing/revocation.
- PR #47 — secure password recovery.
- PR #48 — fail-closed release-gate hardening.
- PR #49 — canonical reconciliation ledger / branch rules.
- PR #50 — device/session metadata, migration `0013`.
- PR #52 — workspace authority and backend permission boundary, migration `0014`.
- PR #54 — server-owned onboarding + immutable TrialGrant + typed bootstrap projection, migration `0015`.
- PR #55 — billing authority foundation, canonical catalog/subscriptions/items/checkouts/payments/webhook journal, migration `0016`.

Identity/workspace/trial/billing-foundation salvage from legacy lines is complete enough that old branches remain reference-only. Future development is normal `main`-based product work.

## 4. Legacy PR disposition

Legacy PR #4, #17 and #18 remain closed and must not be revived as merge candidates.

- #4: identity reference only; useful behavior was selectively reimplemented.
- #17: architecture reconciliation reference only; fail-closed gate work lives on current main.
- #18: historical reference for Billing / Entitlements / Account Settings / Team behavior. Billing foundation is now independently rebuilt on the canonical migration line; remaining useful behavior must be salvaged into focused current-main PRs.

## 5. Migration authority

The authoritative chain now includes:

- `0009_email_verification.sql`
- `0010_telegram_language.sql`
- `0011_registration_legal_consents.sql`
- `0012_password_reset_state.sql`
- `0013_auth_session_metadata.sql`
- `0014_workspace_authority_lifecycle.sql`
- `0015_onboarding_trial_grant.sql`
- `0016_billing_authority_foundation.sql`

Therefore the next schema migration is **`0017`**, unless another current-main schema change lands first.

Legacy migration numbers must never be copied verbatim into the canonical chain.

For every schema PR:

1. read current-main journal and latest migration;
2. allocate the next global number;
3. keep Drizzle schema ↔ SQL migration parity explicit;
4. run fresh PGlite where supported;
5. run fresh real PostgreSQL migration chain before release;
6. create rollback image + DB backup before production migration.

## 6. Current authority model

### Workspace

Canonical server guard: `authenticated session → active membership → explicit permission → active workspace`.

Roles: `owner / admin / member`. Frontend role names are presentation only.

### Onboarding / Trial

`TrialGrant` remains trial authority. Trial begins only at database-owned `FIRST_INTEGRATION_ACTIVATED` after a qualifying finalized business sync with `records_fetched > 0`. UI/connect/test/redirect cannot grant trial.

### Billing foundation

Billing Stage 2A is production-confirmed:

- plans/prices are server-owned versioned data;
- canonical monthly base plan prices are 2,990 / 6,990 / 14,990 RUB;
- subscriptions, subscription items, checkout attempts, payments, payment attempts and YooKassa event journal are durable;
- paid integration capacity is expressed as one priced unit (`unit_slots=1`) multiplied by selected quantity; the approved slot price (349 RUB/month) and the +500 AI request pack price (349 RUB/month) are seeded by migration 0017;
- base-only checkout selection uses quantity 0;
- provider payment identity is durable and required;
- TrialGrant may mirror into a TRIALING subscription but cannot downgrade an existing paid ACTIVE state;
- no payment success/application path exists yet;
- no YooKassa network call exists yet;
- no redirect can activate subscription/payment;
- Entitlements are still a later independent authority.

## 7. Current product order

1. **Stage 2B — YooKassa adapter + replay-safe payment application — ACTIVE.**
   - provider/config boundary;
   - canonical server checkout and idempotent payment creation;
   - webhook journal before mutation;
   - provider payment re-fetch/revalidation;
   - replay-safe succeeded/canceled/failure application;
   - redirect remains UX only.
2. **Effective Entitlements** — deterministic effective access resolver, independent of raw payment state.
3. **Billing Center / Account Settings** — typed server projections and lifecycle controls.
4. **Team / Admin / Notifications**.
5. **Desktop projections** over server-owned billing/entitlements.
6. **Blueprint v2** Signals → Evidence → Investigations → Ask AERA.
7. **Marketing KPI/evidence layer**.

Fixed billing invariants:

- YooKassa/provider state is payment source of truth;
- success/return URL never marks paid state;
- incoming provider events are journaled idempotently before commercial mutation;
- provider object/state is revalidated before applying payment/subscription transitions;
- client-supplied price/amount is never authoritative;
- trial evidence comes from TrialGrant;
- effective entitlements are not the same thing as subscription/payment state.

## 8. Release evidence

Stage 2A PR #55:

- gated head `e6dda8127815faa126955169d08c1b8d0513d5c3`;
- merge/deployed SHA `123ea488e25c02b8a20752d31f75ac5ea27188c1`;
- domain + DB typecheck PASS;
- repo Prettier PASS;
- root ESLint PASS;
- focused billing authority tests 12/12 PASS;
- fresh PostgreSQL 16 `0000→0016` PASS, migration count 17;
- schema↔migration parity PASS including `unit_slots` and base-only quantity 0;
- production migration + exact-SHA health + billing catalog/schema smoke PASS.

GitHub Actions still has an infrastructure failure mode where jobs terminate before steps/runner allocation. Such runs are neither green evidence nor code failures.

## 9. Rules

- `main` is the only source for new code and migrations.
- Legacy/conflict-heavy PRs are salvage references only.
- Frontends never become the source of truth for auth, trial, billing or entitlements.
- Trial starts only from database-owned FIRST_INTEGRATION_ACTIVATED.
- Provider payment state outranks redirect state.
- Webhook processing is durable and idempotent before mutation.
- Tenant access fails closed.
- Zero-step Actions is infrastructure failure, not release evidence.
- Production state is exact deployed SHA + health/schema smoke, not branch position.
