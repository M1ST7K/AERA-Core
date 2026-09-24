# Handoff

## Done

The foundation is a working vertical slice on a fictional demo workspace:
mock CRM + mock commerce (business slots) and website tracking (auxiliary) flow through the
connector SDK, idempotent ingestion, identity graph, deterministic attribution, metrics, data
quality and insights into the HTTP API and the Tauri desktop app (9 pages, Russian UI).

- Tenant store has two implementations (in-memory and PostgreSQL via Drizzle); a parity test
  keeps them identical. `audit_log` and `mapping_profiles` are append-only via triggers.
- The NSIS installer builds: in CI (`desktop-windows-build.yml`) and locally via `cargo-xwin`
  (see [docs/runbooks/release-windows.md](../docs/runbooks/release-windows.md)).
- Signed releases are gated on certificate secrets (`release-windows.yml`).

## Blocked on a human

1. **GitHub Actions billing** — jobs never start ("recent account payments have failed or your
   spending limit needs to be increased"). Fix in GitHub → Settings → Billing and plans.
2. **Code-signing certificate** — add `WINDOWS_CERTIFICATE` and `WINDOWS_CERTIFICATE_PASSWORD`.

## Next

See `next` in [STATE.json](STATE.json). Start with real authentication: `apps/api/src/sessions.ts`
and `POST /v1/auth/demo-session` are the seams; memberships already come from the database.

## How to continue

```bash
pnpm install && pnpm check
pnpm dev:api & pnpm tauri dev
```
