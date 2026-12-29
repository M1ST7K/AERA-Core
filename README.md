# AERA

AERA is a business intelligence layer that sits above a company's existing stack (CRM, commerce,
booking, website). It connects 1–3 business sources, normalises them into one canonical model and
shows verified revenue, funnel, attribution and data quality in a Windows desktop app.

> AERA — слой бизнес-аналитики поверх существующих систем компании. Подключает 1–3 бизнес-источника,
> приводит данные к единой модели и показывает подтверждённую выручку, воронку, атрибуцию и качество
> данных в десктоп-приложении для Windows. Интерфейс — на русском.

The shipped workspace is a **clearly labelled fictional demo** (mock CRM, mock commerce, website
tracking). Real accounts connect through the amoCRM connector, the universal REST connector or
the generic webhook.

## How to trace a sales figure

Suppose a customer visits the website, opens a deal worth 1,000 and pays 400. What should the assistant report?

| Question | Expected result | Where to look |
| --- | --- | --- |
| How much did we collect? | 400 in confirmed payments. The deal amount stays separate. | [Revenue rules](./packages/domain) and [metrics](./packages/metrics) |
| What if the same payment arrives twice? | Replaying the same record must leave the total at 400. | [Ingestion](./packages/ingestion) |
| Which channel gets credit? | If the customer match is ambiguous, leave the payment unattributed. | [Identity](./packages/identity) and [attribution](./packages/attribution) |
| What if payment data is unavailable? | Show an unknown amount and explain which source is missing. | [Data quality](./packages/data-quality) and [KPI selection](./packages/semantic-layer) |

These are illustrative checks using fictional amounts. To inspect how external data enters AERA, start with the [connector contract](./packages/connector-sdk) and run `pnpm test:contracts` after the setup below.

## Principles (non-negotiable)

- Core packages never import connectors and never contain provider names.
- Provider secrets live only on the server (encrypted vault). The desktop `.exe` never contains
  them; session tokens are kept in memory only.
- Unknown is never shown as `0` — it is `—` with a reason.
- Expected revenue is never mixed with paid revenue.
- Attribution is deterministic; every metric carries a trust class
  (`VERIFIED`, `ATTRIBUTED`, `DERIVED`, `DEGRADED`, `UNAVAILABLE`).
- Unsigned builds are never production releases.

## Layout

| Path                           | What                                                                    |
| ------------------------------ | ----------------------------------------------------------------------- |
| `packages/domain`              | Canonical entities, capabilities, mapping, authority, revenue, trust    |
| `packages/connector-sdk`       | Connector contract, sync cursors, webhook signing                       |
| `packages/connector-*`         | amoCRM, universal REST, generic webhook, AERA tracking, mock connectors |
| `packages/connector-testkit`   | Contract tests every connector must pass                                |
| `packages/ingestion`           | Idempotent ingestion pipeline, `TenantStore` interface, in-memory store |
| `packages/identity`            | Identity graph (union-find, ambiguous → unattributed)                   |
| `packages/attribution`         | Deterministic attribution                                               |
| `packages/metrics`             | Metric computation over canonical records                               |
| `packages/data-quality`        | Data quality rules                                                      |
| `packages/insights`            | Explainable insights                                                    |
| `packages/semantic-layer`      | Metric catalog, capability-driven KPI selection                         |
| `packages/integration-runtime` | Wires connectors, vault, store and pipeline together                    |
| `packages/db`                  | Drizzle schema, migrations, PostgreSQL tenant store                     |
| `packages/contracts`           | API DTOs                                                                |
| `packages/api-client`          | Typed client used by the desktop                                        |
| `packages/ui`                  | Design system and Russian i18n messages                                 |
| `apps/api`                     | Hono HTTP API (`/v1`)                                                   |
| `apps/worker`                  | Sync job queue with retries and dead letters                            |
| `apps/tracking`                | Browser tracking snippet (`dist/aera.js`)                               |
| `apps/desktop`                 | Tauri 2 + React Windows app (NSIS installer)                            |
| `infra/`                       | Docker, nginx, deployment and infrastructure isolation                  |
| `tooling/`                     | CI, release and Windows build automation                                |
| `docs/`                        | ADRs, architecture, connectors, security, metrics, runbooks             |

See [ARCHITECTURE.md](ARCHITECTURE.md) for the architecture entry point,
[CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow, and
[SECURITY.md](SECURITY.md) for security reporting.

## Quick start

Requirements: Node 22+, pnpm 10, Rust stable (for the desktop shell). On Linux, Tauri also needs
`libwebkit2gtk-4.1-dev` and friends; on Windows, WebView2 (preinstalled on Windows 10/11).

```bash
pnpm install --frozen-lockfile
cp .env.example .env          # optional, defaults work locally
pnpm dev:api                  # API on http://localhost:8787/v1 with the demo workspace
pnpm tauri dev                # desktop app (or `pnpm dev:desktop` for the browser at :1420)
```

Locally the API and worker run the demo on an in-memory store. `AERA_ENV=production` switches to
PostgreSQL (`DATABASE_URL`, `AERA_CREDENTIALS_KEY` required), disables all demo provisioning and
refuses to start if either is missing; unknown `AERA_ENV` values are rejected. See
[docs/runbooks/local-development.md](docs/runbooks/local-development.md).

## Scripts

| Script                                 | Purpose                                     |
| -------------------------------------- | ------------------------------------------- |
| `pnpm check`                           | lint + typecheck + tests                    |
| `pnpm test:repo`                       | root, size and dependency boundary checks   |
| `pnpm test` / `pnpm test:contracts`    | all tests / connector contract tests only   |
| `pnpm format:check`                    | Prettier                                    |
| `pnpm db:generate` / `pnpm db:migrate` | Drizzle migration generation / apply        |
| `pnpm build:desktop`                   | Vite build of the desktop frontend          |
| `pnpm build:tracking`                  | Build the tracking snippet                  |
| `pnpm tauri build --bundles nsis`      | Windows installer (run on Windows or in CI) |

## Production server image

Production API and worker processes require `AERA_BUILD_SHA` to be the exact 7–40 character Git
commit for the deployed image. The production Compose file fails before build if it is missing.
Set it from the commit being deployed, for example `AERA_BUILD_SHA=$(git rev-parse HEAD)`, then run
the production Compose build/up flow. `/v1/health` and the worker health endpoint expose that SHA so
an operator can verify which code is actually running.

## Native CRM funnel authority (B5)

The existing analytics funnel (`sessions → intents → committed → completed → paid`) remains the
provider-neutral KPI funnel. A real CRM-stage funnel is a separate read model and never replaces or
reinterprets it.

- `crm_pipelines`, `crm_pipeline_stages` and `crm_deals` are the only pipeline/stage/deal authority.
- Provider pipeline/stage identifiers are mapped to stable Core identifiers; labels are display
  metadata, not identity.
- Stage history is append-only evidence. A first sync establishes the observed baseline and never
  fabricates a transition. Later incremental changes may be recorded as `sync_observation`; an
  upstream historical event is `provider_history` only when the provider supplied its timestamp.
- Time-in-stage and conversion evidence are nullable when history is incomplete. Unknown is never
  converted to zero or inferred from the current snapshot.
- The read model is exposed separately from the legacy semantic funnel, is tenant-scoped, and does
  not return provider payloads or client PII.

## Workspace API key / MCP authority (B6)

Machine access is a read-only adapter over existing Core authorities; it is not a second analytics
or AI data model.

- API-key secrets are generated once with CSPRNG, returned only on creation and persisted only as a
  SHA-256 digest plus a non-secret display prefix. Revocation is immediate.
- Keys are workspace-scoped and grant only explicit read scopes: `metrics.read`, `funnel.read`,
  `signals.read`, `ask.read`. There are no mutation, SQL, connector-payload or credential scopes.
- Session-authenticated owners/admins create, list and revoke keys. Machine calls authenticate only
  with `Authorization: Bearer aera_live_*`; a workspace path never overrides the key's workspace.
- MCP exposes only `get_metrics`, `get_funnel`, `get_signals` and `ask_aera`, backed by the same
  canonical Core read models as the product. Tool responses exclude connector secrets and raw client
  PII by default.
- Every machine call is rate-limited per key and writes a metadata-only audit event containing key
  id, tool/scope and request outcome; prompts and returned business payloads are not copied into the
  audit log.
- The HTTP MCP endpoint is stateless and follows the current Streamable HTTP request model. Unsupported
  protocol versions or methods fail closed; API keys are not treated as browser sessions.

## Windows installer and releases

- `.github/workflows/desktop-windows-build.yml` is a manual fallback that builds the unsigned
  NSIS `.exe` on `windows-latest` and uploads it as `aera-windows-unsigned-<sha>`. Unsigned artifacts
  are for testing only.
- `.github/workflows/release-windows.yml` builds a **signed** release. It refuses to run without
  the `WINDOWS_CERTIFICATE` (base64 `.pfx`) and `WINDOWS_CERTIFICATE_PASSWORD` repository secrets,
  verifies the Authenticode signature and publishes a draft GitHub release.
- Signing keys are never committed. See [docs/runbooks/release-windows.md](docs/runbooks/release-windows.md).

## Documentation

- [Production VPS deploy](docs/runbooks/production-deploy.md)
- [Windows release](docs/runbooks/release-windows.md)
- [ADRs](docs/adr/README.md)
- [Architecture](docs/architecture/overview.md)
- [Connector authoring](docs/connectors/authoring.md), [generic webhook](docs/connectors/generic-webhook.md), [amoCRM](docs/connectors/amocrm.md)
- [Security](docs/security/overview.md)
- [Metric catalog](docs/metrics/catalog.md)
- [Runbooks](docs/runbooks/)
- Agent rules: [AGENTS.md](AGENTS.md)
