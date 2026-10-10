# Repository decisions for coding agents

- Keep one owner and one source of truth for each responsibility.
- Before creating a file, identify its responsibility, owning module, why an existing file cannot own it, whether it is generated, and whether Git should track it.
- Preserve the application and package boundaries in [AGENTS.md](../AGENTS.md).
- Keep generated output in ignored paths; never commit installers, credentials, or mutable agent state.
- Run `pnpm test:repo` after changing dependencies, root layout, or tracked assets.
- Treat [AERA reconciliation status](../docs/product/AERA_RECONCILIATION_STATUS.md) as the canonical ledger for which branch/history is authoritative and what legacy Blueprint work still needs salvage.
- `main` is the only core branch from which new product work and production deployment may start. Legacy Blueprint Phase branches are reference/salvage sources only; never blind-merge their historical migration stacks into current `main`.
- Migration numbers are global across the repository. Before adding a migration, verify the current `main` journal and latest migration; legacy branch numbers have no authority.
- Port legacy Blueprint work in focused PRs by authority boundary (identity, workspace, billing, entitlements, account settings, team/admin/notifications) and add tests for the ported behavior before moving on.
- Never call a phase production-ready from static review alone. A zero-step GitHub Actions job is an infrastructure failure, not passing evidence.
- Release candidates must execute the fail-closed foundation gate, including fresh PGlite and real PostgreSQL migration verification, API flow, contracts, client builds, and native checks when applicable.
