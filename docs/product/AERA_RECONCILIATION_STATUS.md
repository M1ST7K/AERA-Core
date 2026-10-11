# AERA reconciliation status

Status: **canonical implementation/reconciliation ledger**  
Updated: **2026-10-11**

This file records which repository line is authoritative and how legacy Blueprint branches may be reused. It exists to prevent old stacked histories from being merged back into production after their useful changes have been reimplemented or selectively salvaged.

## 1. Canonical source of truth

- `main` is the only deployable core branch.
- `M1ST7K/AERA-Website:main` is the only deployable website branch.
- Legacy Blueprint branches/PRs are historical **salvage sources**, never deploy targets.
- New product work must branch from current `main`, never from an old Phase branch.
- Production readiness is proven by executed gates and health checks, not by a green-looking or zero-step GitHub job.

## 2. Production/runtime snapshot

The current verified production runtime after Stage 1B is:

- Core API/worker functional SHA: `d3401b8b92801db920d52d7b150a07ab0babc450`
- Core PostgreSQL migration count: **16**, through `0015_onboarding_trial_grant.sql`
- Website: `267444209c8285f6d4cd0a67670c82d13b5d7a36`
- Core public health: `https://api.aera-platform.ru/v1/health`
- Website public health: `https://aera-platform.ru/api/health`

Current `main` is allowed to be ahead by documentation-only commits. Never infer deployment from Git history alone; compare the public health `commitSha`, database migration evidence and candidate being evaluated.

Stage 1B production smoke confirmed:

- API and worker healthy on the same Stage 1B image;
- public and loopback health report `d3401b8b92801db920d52d7b150a07ab0babc450`;
- production DB has 16 migrations;
- onboarding backfill created state for 5 existing workspaces;
- migration created 0 retroactive TrialGrant rows;
- trial append-only and sync-activation triggers are present;
- unauthenticated bootstrap still fails closed with HTTP 401;
- rollback image and compressed database backup were retained before migration;
- temporary release-gate directories were removed after deploy.

## 3. Reconciliations already completed on current main

Production-safe/current-main ports and authority slices include:

- PR #39 — required integration catalog and marketing ingestion.
- PR #41 — integration production hardening.
- PR #40 + #45 — registration consent evidence plus strict-TypeScript fixes.
- PR #46 — account session listing/revocation ported from the old identity line.
- PR #47 — secure password recovery ported onto the real production migration chain.
- PR #48 — fail-closed release-gate hardening recovered from the legacy architecture reconciliation line.
- PR #49 — canonical reconciliation ledger and branch rules on current `main`.
- PR #50 — final missing device/session metadata slice from legacy identity work, including additive migration `0013_auth_session_metadata` and migration regressions.
- PR #52 — canonical workspace authority: owner/admin/member, explicit permissions, membership/workspace lifecycle and backend bootstrap authority; migration `0014`.
- PR #54 — backend-owned onboarding + immutable TrialGrant authority and typed bootstrap projection; migration `0015`.

Identity salvage from old PR #4 and workspace/trial salvage from the old Blueprint line are complete enough to retire those old branches as merge candidates. Future work is normal `main`-based product development.

## 4. Legacy PR disposition

The old Blueprint PRs are explicitly closed and retained only as historical sources:

### PR #4 — Phase 1 identity lifecycle foundation

**State:** closed, not merged.  
**Disposition:** legacy reference only. Identity work that remained useful was reimplemented selectively on current `main` through #25/#37/#38/#46/#47/#50.

### PR #17 — architecture reconciliation

**State:** closed, not merged.  
**Disposition:** superseded. Its useful fail-closed gate work lives on current `main` through #48; this ledger from #49 is the current architecture/reconciliation authority.

### PR #18 — unified Billing + Account Settings reconciliation

**State:** closed, not merged.  
**Disposition:** primary historical salvage source for Billing / Entitlements / Account Settings / Team-related logic. It remains valuable for reading, but no branch, schema or migration from it has direct production authority.

No legacy PR should be reopened merely to make it mergeable. Missing behavior must be rebuilt in focused PRs from current `main`.

## 5. Migration authority

The current production line owns migration numbering. The active chain now includes:

- `0009_email_verification.sql`
- `0010_telegram_language.sql`
- `0011_registration_legal_consents.sql`
- `0012_password_reset_state.sql`
- `0013_auth_session_metadata.sql`
- `0014_workspace_authority_lifecycle.sql`
- `0015_onboarding_trial_grant.sql`

Therefore the next schema migration from current `main` is **`0016`**, unless another `main` change lands first.

Legacy Phase branches used overlapping numbers for unrelated product migrations. Those files must never be copied into `main` under their historical numbers.

For every salvage/product PR with schema changes:

1. read the current migration journal and latest SQL migration on `main`;
2. allocate the next global migration number;
3. regenerate/repair snapshot metadata required by the current DB tooling;
4. run a fresh PGlite migration chain;
5. run a real PostgreSQL migration chain before release.

## 6. Current product order

Workspace authority and backend onboarding/TrialGrant are production-confirmed. Continue in small authority-boundary PRs:

1. **Billing foundation + YooKassa — ACTIVE NEXT**: canonical plans/prices, subscription commercial state, CRM capacity/items, CheckoutAttempt/Payment/PaymentAttempt/webhook journal and provider-authoritative payment lifecycle rebuilt on current migration `0016+`.
2. **Entitlements** — effective product access as a separate server authority from payment/subscription state.
3. **Billing Center / Account Settings** — server-authoritative billing projections, profile/security/company settings and typed contracts, selectively salvaged from #18.
4. **Team / Admin / Notifications** — only after workspace/account/billing authorities exist on current `main`.
5. **Desktop projections** — UI follows typed contracts and server authority; Desktop never becomes the billing/auth source of truth.
6. **Blueprint v2 product loop** — Signals → Evidence → Investigations → Ask AERA, only after the v1 authority foundations above are reconciled on the actual production line.
7. **Marketing KPI/evidence layer** — product-facing evidence and KPI expansion after authority foundations.

Billing invariants are fixed before implementation:

- YooKassa server webhook is payment source of truth;
- success/return URL never marks a subscription paid;
- provider events are journaled idempotently before applying commercial state transitions;
- START / BUSINESS / PRO prices are versioned server data, not frontend constants;
- trial evidence from `TrialGrant` is input to commercial state, not a client toggle;
- effective entitlements remain a later resolver and must not be conflated with raw payment state.

Do not move to the next authority boundary until the current slice has tests, migration evidence where applicable, and a rollback-safe deployment plan.

## 7. Mandatory release gate

A release candidate must execute, not merely schedule:

- frozen install;
- repository/deploy contract checks;
- fresh migration chain on PGlite;
- fresh/current migration chain on real PostgreSQL;
- format/lint/typecheck;
- unit and integration tests;
- explicit API flow (`test:api-flow`);
- connector contracts;
- Desktop and tracking builds;
- Rust fmt/clippy/tests where the Tauri shell changes;
- Windows NSIS release build when native release code changes.

A GitHub Actions run with no allocated runner and zero executed steps is an infrastructure failure, never release evidence.

Stage 1B was accepted only after exact-head VPS reconstruction from GitHub-verified blobs, affected-package typechecks, repo-format check, root ESLint, focused PGlite tests, API regression, and fresh PostgreSQL 16 `0000→0015` migration evidence.
