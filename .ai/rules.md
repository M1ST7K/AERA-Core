# Repository decisions for coding agents

- Keep one owner and one source of truth for each responsibility.
- Before creating a file, identify its responsibility, owning module, why an existing file cannot own it, whether it is generated, and whether Git should track it.
- Preserve the application and package boundaries in [AGENTS.md](../AGENTS.md).
- Keep generated output in ignored paths; never commit installers, credentials, or mutable agent state.
- Run `pnpm test:repo` after changing dependencies, root layout, or tracked assets.
