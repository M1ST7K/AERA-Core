# AERA architecture

The [system overview](docs/architecture/overview.md) describes the application flow and package responsibilities. `apps/` contains executable entry points, `packages/` contains product modules, `infra/` owns production infrastructure, and `tooling/` owns build and verification scripts.

## Product architecture direction

The proposed next product/architecture iteration is documented in
[`docs/architecture/BLUEPRINT_V2.md`](docs/architecture/BLUEPRINT_V2.md).

Blueprint v2 evolves AERA from dashboard-first analytics toward the product loop
`Observe -> Detect -> Investigate -> Prove -> Act`. It preserves the existing canonical model,
deterministic attribution, trust classes, data-quality propagation, connector isolation and modular-monolith
boundaries. Until an implementation phase is merged, the current code and the system overview remain the
source of truth for shipped behavior.

The machine checked dependency rules are in [tooling/ci/repository.test.mjs](tooling/ci/repository.test.mjs). Production infrastructure isolation is checked by [infra/isolation/isolation.mjs](infra/isolation/isolation.mjs). Run `pnpm test:repo` and `pnpm test:deploy-contract` when changing these boundaries.

In the desktop client, cohesive overview and connection flows live under `apps/desktop/src/features/`. Small standalone routes stay in `pages/`; shared page display helpers remain there until they have a clearer owner. `packages/ui` owns reusable components and base tokens, while `visual-system.css` applies the desktop Pearl and Liquid Glass theme and `app.css` owns desktop layout.
