# AGENTS.md — rules for coding agents

Read this before changing anything. Architecture: [docs/architecture/overview.md](docs/architecture/overview.md).
Decisions: [docs/adr/](docs/adr/README.md). Durable agent guidance: [.ai/rules.md](.ai/rules.md).

## Hard rules

1. **Boundaries.** `packages/domain`, `identity`, `attribution`, `metrics`, `data-quality`,
   `insights`, `semantic-layer`, `ingestion` never import `@aera/connector-*`. ESLint
   (`no-restricted-imports`) enforces it; do not disable the rule.
2. **No provider names in core.** Providers are described by capabilities and mapping profiles.
   A provider name may appear only inside its connector package.
3. **Secrets are server-side only.** Never put provider credentials, signing keys or API secrets
   into `apps/desktop`, `packages/ui`, `packages/api-client` or `apps/tracking`. Tokens stay in
   memory — no `localStorage`/`sessionStorage`. CI greps client bundles.
4. **Unknown ≠ 0.** A metric that cannot be computed is `value: null` with `availability` and a
   reason; the UI renders `—`.
5. **Revenue semantics.** Expected, committed, verified paid, refunded, net and attributed revenue
   are separate `RevenueType`s. Never sum them together.
6. **Deterministic attribution.** No probabilistic matching. Ambiguous identity → unattributed.
7. **Trust classes** on every metric: `VERIFIED`, `ATTRIBUTED`, `DERIVED`, `DEGRADED`,
   `UNAVAILABLE`.
8. **Business sources:** limited per plan, in untyped slots (any capability mix). Payment-only
   sources (a bank statement, an acquiring account: `payments` and no other business capability)
   and auxiliary sources (tracking, webhooks) do not use slots; see `occupiesSourceSlot` and
   ADR-004.
9. **Tenancy.** Every table row carries `workspace_id`; every query goes through
   `TenantStore.forWorkspace(id)`. `audit_log` and `mapping_profiles` are append-only (DB triggers).
10. **Demo data is fictional** and labelled as demo in the UI.
11. **UI:** Russian, all strings via i18n keys in `packages/ui/src/i18n/ru.ts`; light theme on the AERA
    brand (`docs/brand/README.md`): ink on warm paper, orange only as the signal accent.
12. **Tauri:** minimal capabilities (`capabilities/default.json`), strict CSP. Adding a permission
    or `connect-src` origin needs an ADR note.
13. **Releases:** never commit signing keys; unsigned builds are not releases.

## Workflow

- `pnpm format:check && pnpm check && pnpm test:contracts` must pass before pushing.
- Rust: `cargo fmt --check` and `cargo clippy --locked -- -D warnings` in `apps/desktop/src-tauri`.
- Schema change → edit `packages/db/src/schema.ts`, run `pnpm db:generate`, commit the migration,
  and keep `store-parity.test.ts` green (memory and PostgreSQL stores must agree).
- New connector → follow [docs/connectors/authoring.md](docs/connectors/authoring.md) and pass
  `@aera/connector-testkit` contract tests.
- New metric → add to the semantic layer catalog and [docs/metrics/catalog.md](docs/metrics/catalog.md),
  with its trust class and unavailable conditions.
- One logical change per commit. Keep mutable task state in ignored `.ai/state/` or `.ai/tasks/`.

## Code style

TypeScript strict (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), extensionless
imports, Prettier (no semicolons, single quotes, width 100). Money is integer minor units.
Timestamps are ISO-8601 UTC strings.
