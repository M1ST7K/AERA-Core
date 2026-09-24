# Runbook: local development

## Start

```bash
pnpm install
pnpm dev:api          # http://localhost:8787/v1, demo workspace preloaded
pnpm tauri dev        # desktop window; Vite dev server on :1420
```

`pnpm dev:worker` starts the sync worker (health on `:8788`). The demo API performs the initial
sync itself, so the worker is optional locally.

## Store

| `AERA_STORE`       | Behaviour                                                       |
| ------------------ | --------------------------------------------------------------- |
| `memory` (default) | In-memory tenant store, reset on restart                        |
| `pglite`           | In-process PostgreSQL, migrations applied on start (`.pglite/`) |

`pnpm db:migrate` applies migrations to `DATABASE_URL`, or to PGlite at `AERA_PGLITE_DIR`
(default `.pglite`) when `DATABASE_URL` is empty.

## Checks before pushing

```bash
pnpm format:check && pnpm check && pnpm test:contracts
cargo fmt --check --manifest-path apps/desktop/src-tauri/Cargo.toml
```

## Troubleshooting

- Desktop shows "Сервер AERA недоступен": the API is not running or `VITE_AERA_API_URL` points elsewhere.
  The Tauri CSP only allows `http://localhost:8787` and `https://api.aera.app`.
- `401` on webhooks: the `x-aera-signature` / `x-aera-timestamp` pair is wrong or older than 300 s.
