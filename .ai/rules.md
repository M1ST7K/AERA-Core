# Repository decisions for coding agents

- Keep one owner and one source of truth for each responsibility.
- Before creating a file, identify its responsibility, owning module, why an existing file cannot own it, whether it is generated, and whether Git should track it.
- Preserve the application and package boundaries in [AGENTS.md](../AGENTS.md).
- Keep generated output in ignored paths; never commit installers, credentials, or mutable agent state.
- Run `pnpm test:repo` after changing dependencies, root layout, or tracked assets.

- Treat [AERA PRODUCT LOGIC BLUEPRINT v1](../docs/product/AERA_PRODUCT_LOGIC_BLUEPRINT_V1.md) as the canonical source of truth for identity, workspace, onboarding, trial, billing, entitlements, integrations, notifications and admin lifecycle. Any intentional deviation requires an ADR before merge.
- Never create a second auth/billing/entitlement implementation beside the owning module. Evolve the existing owner.
- New tenant-owned business data must be workspace-scoped. User identity is not a tenant boundary.

- Organization in the product blueprint maps to the existing Workspace aggregate. Follow [ADR-016](../docs/adr/ADR-016-workspace-membership-authority.md): do not create a parallel organization table or duplicate owner_user_id authority; active Membership + centralized permissions are canonical.
