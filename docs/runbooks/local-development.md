# Runbook: local development

The repository owns source code and project-specific generated state. Keep shared Rust, MSVC,
PostgreSQL binaries and the pnpm store outside `E:\AERA`. On this Windows workstation,
`tooling/windows/aera-build-env.cmd` uses `E:\DevTools\Rust` and `E:\DevTools\MSVC` by default;
set `AERA_DEVTOOLS` if those shared tools live elsewhere. Rust build output stays in ignored
`.local/aera-target`. The pnpm default global store also stays outside the repository.

## Start

```bash
pnpm install --frozen-lockfile
pnpm dev:api          # http://localhost:8787/v1, demo workspace preloaded
pnpm tauri dev        # desktop window; Vite dev server on :1420
```

`pnpm dev:worker` starts the sync worker (health on `:8788`). The demo API performs the initial
sync and executes manual syncs in-process, so the worker is optional locally.

## Environments

| `AERA_ENV`                            | Behaviour                                                                                                                                                       |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| unset, `local`, `development`, `test` | Fictional demo workspace in an in-memory store, demo sessions enabled                                                                                           |
| `production`                          | Requires `DATABASE_URL`, `AERA_CREDENTIALS_KEY` and an independent `AERA_SECURITY_HASH_KEY`; no demo data or demo sessions; sync jobs run only in `apps/worker` |
| anything else                         | API and worker refuse to start                                                                                                                                  |

`pnpm db:migrate` applies migrations to `DATABASE_URL`, or to PGlite at `AERA_PGLITE_DIR`
(default `.pglite`) when `DATABASE_URL` is empty.

## Checks before pushing

```bash
pnpm format:check && pnpm test:repo && pnpm check && pnpm test:contracts
cargo fmt --check --manifest-path apps/desktop/src-tauri/Cargo.toml
```

## Demo desktop build

An unsigned QA build can target the local fictional demo API and enter the demo workspace
automatically. Start `pnpm dev:api`, then build with
`VITE_AERA_API_URL=http://127.0.0.1:8787/v1` and `VITE_AERA_AUTO_DEMO=1`. This flag is rejected
when `VITE_AERA_RELEASE=1`, so an official release cannot accidentally enable demo login. The QA
executable remains a client and requires the local API to be running.

## Troubleshooting

- Desktop shows "Сервер AERA недоступен": the API is not running or `VITE_AERA_API_URL` points elsewhere.
  The Tauri CSP only allows `http://localhost:8787` and `https://api.aera.app`.
- `401` on webhooks: the `x-aera-signature` / `x-aera-timestamp` pair is wrong or older than 300 s.
