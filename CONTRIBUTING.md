# Contributing to AERA

Use Node 22 and the pnpm version declared in `package.json`. From the repository root, run `pnpm install --frozen-lockfile`, then `pnpm verify:foundation`. The default pnpm store is outside this repository; generated application output belongs in ignored `dist/`, `.local/`, or `artifacts/`.

Before adding a file, identify its owner and responsibility, check for an existing source of truth, and decide whether Git should track it. Follow [AGENTS.md](AGENTS.md) for product invariants and [ARCHITECTURE.md](ARCHITECTURE.md) for package boundaries. Keep each change reviewable and include the tests that show its effect.
