# AERA reconciliation status

Status: **canonical implementation/reconciliation ledger**  
Updated: **2026-10-11**

This file records which repository line is authoritative and how legacy Blueprint branches may be reused. It exists to prevent old stacked histories from being merged back into production after their useful changes have been reimplemented or selectively salvaged.

## 1. Canonical source of truth

- `main` is the only deployable core branch.
- `M1ST7K/AERA-Website:main` is the only deployable website branch.
- A legacy Blueprint branch or PR is a **source for salvage**, not a deploy target.
- New product work must branch from current `main`, never from an old Phase branch.
- Production readiness is proven by executed gates and health checks, not by a green-looking or zero-step GitHub job.

## 2. Production snapshot at this audit

The runtime release verified during the 2026-10-11 reconciliation was:

- Core API: `9f86e3a3473b845209e6ee247a2efa24e7224b5d`
- Website: `267444209c8285f6d4cd0a67670c82d13b5d7a36`
- Core public health: `https://api.aera-platform.ru/v1/health`
- Website public health: `https://aera-platform.ru/api/health`

Later documentation/CI-only commits may advance `main` without requiring a runtime rebuild. Always compare the deployed health `commitSha` with the code change being evaluated.

## 3. Reconciliations already completed on current main

Recent production-safe ports include:

- PR #39 — required integration catalog and marketing ingestion.
- PR #41 — integration production hardening.
- PR #40 + #45 — registration consent evidence plus strict-TypeScript fixes.
- PR #46 — account session listing/revocation ported from the old identity line.
- PR #47 — secure password recovery ported onto the real production migration chain.
- PR #48 — fail-closed release-gate hardening recovered from the legacy architecture reconciliation line.

These ports are authoritative even when an older Blueprint PR still contains a similar implementation.

## 4. Divergent legacy PRs

The remaining old PRs are not a linear stack that can be merged safely:

### PR #4 — Phase 1 identity lifecycle foundation

This branch accumulated hundreds of later stacked commits. It diverges from current production `main` and uses an old migration/history line. Parts of its identity work have already been reimplemented safely in PRs #46 and #47.

**Rule:** do not merge #4 wholesale. Audit its promised features and port only missing behavior in focused PRs from current `main`.

### PR #17 — architecture reconciliation

Its runtime-independent release-gate hardening has been salvaged through PR #48. The old PR still points at a divergent Phase-8 baseline.

**Rule:** keep it as historical design input only; do not merge its branch into production.

### PR #18 — unified Billing + Account Settings reconciliation

This branch contains substantial product work that is still valuable, but it is based on a different migration/history line. In particular, legacy Blueprint packages such as `@aera/billing` and `@aera/entitlements` are not present as standalone packages in current `main`.

**Rule:** #18 is the primary source for future Billing/Entitlements/Account Settings salvage, but every slice must be rebuilt on the current migration chain.

## 5. Migration authority

The current production line owns migration numbering. At this audit the chain includes:

- `0009_email_verification.sql`
- `0010_telegram_language.sql`
- `0011_registration_legal_consents.sql`
- `0012_password_reset_state.sql`

Legacy Phase branches used overlapping numbers for unrelated product migrations. Those files must never be copied into `main` under their historical numbers.

For every salvage PR:

1. read the current migration journal and latest SQL migration on `main`;
2. allocate the next global migration number;
3. regenerate/repair any snapshot metadata required by the current DB tooling;
4. run a fresh PGlite migration chain;
5. run a real PostgreSQL migration chain before release.

## 6. Salvage order from legacy Blueprint work

Use small PRs with one authority boundary at a time:

1. **Identity remainder** — audit #4 for lifecycle/security behavior not already present after #46/#47.
2. **Workspace authorization and lifecycle** — membership authority, permissions, onboarding/trial state.
3. **Billing foundation** — plans, prices, subscription commercial state and payment-provider authority.
4. **Entitlements** — effective access as a separate authority from payment/subscription state.
5. **Billing Center / Account Settings** — server-authoritative projections and account/company settings from #18.
6. **Team / Admin / Notifications** — only after the underlying workspace/account authorities exist on current `main`.
7. **Desktop projections** — UI follows typed contracts and server authority; it never becomes the billing/auth source of truth.

Do not move to the next slice until the current slice has tests, migration evidence where applicable, and an explicit rollback-safe deployment plan.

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
