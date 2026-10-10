# AERA architecture

The [system overview](docs/architecture/overview.md) describes the application flow and package responsibilities. `apps/` contains executable entry points, `packages/` contains product modules, `infra/` owns production infrastructure, and `tooling/` owns build and verification scripts.

The machine checked dependency rules are in [tooling/ci/repository.test.mjs](tooling/ci/repository.test.mjs). Production infrastructure isolation is checked by [infra/isolation/isolation.mjs](infra/isolation/isolation.mjs). Run `pnpm test:repo` and `pnpm test:deploy-contract` when changing these boundaries.

The canonical branch/reconciliation ledger is [docs/product/AERA_RECONCILIATION_STATUS.md](docs/product/AERA_RECONCILIATION_STATUS.md). Legacy Blueprint phase branches are salvage sources only; new product work and migrations start from current `main`.

In the desktop client, cohesive overview and connection flows live under `apps/desktop/src/features/`. Small standalone routes stay in `pages/`; shared page display helpers remain there until they have a clearer owner. `packages/ui` owns reusable components and base tokens, while `visual-system.css` applies the desktop Pearl and Liquid Glass theme and `app.css` owns desktop layout.
