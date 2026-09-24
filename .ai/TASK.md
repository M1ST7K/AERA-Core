# Current task

**Goal:** AERA foundation per the master blueprint (Windows desktop v2): a working vertical slice
from connectors to the Windows desktop app, on a fictional demo workspace.

## Scope

- Monorepo, ADRs, architecture diagram.
- Canonical domain, connector SDK, mock providers, generic webhook, website tracking.
- Identity, deterministic attribution, metrics, data quality, insights, semantic layer.
- PostgreSQL schema + migrations, tenant isolation, ingestion with idempotency, worker.
- HTTP API, Tauri 2 desktop app (Russian UI), NSIS installer built in CI.
- CI, signed-release gate, docs.

## Acceptance criteria

- 1, 2 and 3 business sources (including the same provider twice) produce correct metrics.
- Unknown values are never shown as `0`; expected and paid revenue are never mixed.
- Every metric has a trust class.
- Core never imports connectors (lint-enforced).
- No secrets in the desktop bundle.
- Memory and PostgreSQL stores produce identical results.
- NSIS `.exe` is produced by `desktop-windows-build.yml`; releases require signing secrets.

## Out of scope (next phases)

Real authentication (IdP), real provider connectors, CSV import, auto-updater, write-back actions.
