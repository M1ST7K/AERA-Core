# AERA architecture

The [system overview](docs/architecture/overview.md) describes the application flow and package responsibilities. `apps/` contains executable entry points, `packages/` contains product modules, `infra/` owns production infrastructure, and `tooling/` owns build and verification scripts.

## Product logic blueprints

The current implemented-stack lifecycle remains defined by
[`docs/product/AERA_PRODUCT_LOGIC_BLUEPRINT_V1.md`](docs/product/AERA_PRODUCT_LOGIC_BLUEPRINT_V1.md), together with the
[implementation ledger](docs/product/AERA_IMPLEMENTATION_STATUS.md) and
[architecture map](docs/product/AERA_ARCHITECTURE_MAP.md).

The proposed successor product direction is documented in
[`docs/product/AERA_PRODUCT_LOGIC_BLUEPRINT_V2.md`](docs/product/AERA_PRODUCT_LOGIC_BLUEPRINT_V2.md).
Blueprint v2 is intentionally based on the canonical Phase 10 stack and evolves AERA toward the product loop
`Observe -> Detect -> Investigate -> Prove -> Act` without creating parallel Identity, Onboarding, Trial,
Billing, Entitlement, IntegrationSlot or authorization authorities.

Until v2 is explicitly adopted, v1 remains the canonical behavior contract. The v2 documentation PR must stay
stacked on the actual canonical Phase 10 head until the earlier stack is runtime-validated/merged or the branch
is safely rebased onto its merged successor.

The machine checked dependency rules are in [tooling/ci/repository.test.mjs](tooling/ci/repository.test.mjs). Production infrastructure isolation is checked by [infra/isolation/isolation.mjs](infra/isolation/isolation.mjs). Run `pnpm test:repo` and `pnpm test:deploy-contract` when changing these boundaries.

In the desktop client, cohesive overview and connection flows live under `apps/desktop/src/features/`. Small standalone routes stay in `pages/`; shared page display helpers remain there until they have a clearer owner. `packages/ui` owns reusable components and base tokens, while `visual-system.css` applies the desktop Pearl and Liquid Glass theme and `app.css` owns desktop layout.
