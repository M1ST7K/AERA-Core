# Handoff

## Latest: corrective verification pass on PR #1

Verified head: `cd0235f` (38 corrective commits by other authors, merged) plus the fixes below. The FK-ordering fix (item 2) landed independently on both sides; the merge keeps the remote version and its tests. Local
verification is green; **GitHub Actions has not run** (see blockers).

### Commands and results (local, Linux, Node 22, pnpm 10.33.3, Rust 1.98.1)

| Command                                                                               | Result                                              |
| ------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `pnpm install --frozen-lockfile`                                                      | ok, lockfile up to date                             |
| `pnpm format:check`                                                                   | ok (was failing on 10 files at `d85914b`)           |
| `pnpm lint`                                                                           | ok, 0 warnings                                      |
| `pnpm typecheck`                                                                      | ok (was failing in `@aera/worker` at `d85914b`)     |
| `pnpm test`                                                                           | 13 files, 188 tests passed (was 1 file failing)     |
| `pnpm test:contracts`                                                                 | 3 files, 97 tests passed                            |
| `AERA_PGLITE_DIR=/tmp/x pnpm db:migrate`                                              | ok                                                  |
| `pnpm build:desktop` / `pnpm build:tracking`                                          | ok (`dist/aera.js` 2.9 kB)                          |
| client bundle secret grep (same pattern as `ci.yml`)                                  | clean                                               |
| `cargo fmt --check` / `cargo clippy --locked -- -D warnings` (in `src-tauri`)         | ok                                                  |
| `pnpm tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis` | ok, unsigned `AERA_0.1.0_x64-setup.exe` (see STATE) |

PGlite coverage requested in review (all in `packages/integration-runtime/src/store-parity.test.ts`
and `apps/worker/src/worker.test.ts`):

- credential persistence across a new `IntegrationRuntime` + connector resolution through
  `ConnectorRegistry` after restart — `survives a runtime restart…`, `a restarted runtime executes
queued jobs via the registry…`
- `claimSyncJobs` with queued / due rate_limited / future rate_limited / stale running — `claims due
queued and rate-limited jobs exactly once…`
- durable worker scheduling and execution on PostgreSQL, including crash recovery — `on PostgreSQL:
schedules once per bucket, executes, and reclaims jobs of a crashed worker`
- expected vs verified revenue separation on PostgreSQL — `keeps expected and verified paid revenue
separate in the database`
- 1/2/3 business sources and same-provider-twice — `acceptance.test.ts` Workspaces 1–6 (green)

Manual smoke checks: `AERA_ENV=production` without `DATABASE_URL` or without
`AERA_CREDENTIALS_KEY` refuses to start (API and worker); `AERA_ENV=staging` refuses to start;
demo API `POST …/connections/conn_demo_1/sync` returns 202 `queued` and the job completes.

### Defects found and fixed

1. **Typecheck** — `IntegrationRuntime.resolver` optional field violated
   `exactOptionalPropertyTypes`.
2. **FK violation (every PGlite test failed)** — `addConnection` stored the credential before the
   connection row it references. Now connection first, credential second, rollback on failure.
3. **Prettier** — 10 files unformatted.
4. **Queue race: double execution** — `enqueueSyncJob` did check-then-upsert; a concurrent
   scheduler could reset a claimed `running` job to `queued`. Now `insertSyncJob`
   (`ON CONFLICT DO NOTHING`).
5. **Jobs stuck in `running`** — a worker crash left claimed jobs running forever. `claimSyncJobs`
   takes a lease cutoff (`DEFAULT_SYNC_LEASE_MS` = 30 min) and reclaims them. `startInitialSync`
   failures are now recorded on the job instead of escaping.
6. **Worker robustness** — overlapping ticks exceeded the concurrency limit; timer callbacks had
   unhandled promise rejections (a DB blip would crash the process). Failure `errorCode` was
   `error.name` (`"Error"`); now the connector error code or `SYNC_FAILED`.
7. **Demo manual sync never ran** — the API enqueued, but nothing consumed the queue in the demo
   process. The demo bootstrap drains in-process via `onSyncEnqueued`; production leaves it unset.
8. **Tracking rate-limit bypass** — the per-client key trusts `x-forwarded-for`/`x-real-ip`/
   `cf-connecting-ip`, which clients control. Added a per-site ceiling (6 000/min) and bounded the
   limiter key map (10 000 keys).
9. **Fail-open environment** — any `AERA_ENV` other than `production` (e.g. `prod`, `staging`)
   silently started with demo data and demo sessions. Unknown values now abort startup.
10. **Docs** — `AERA_STORE=pglite` was removed from the API by the corrective commits but still
    documented; README, runbook, architecture and `.env.example` updated.

Reviewed with no change needed: tenant scoping of credentials/jobs (every query filters
`workspace_id`, cross-workspace writes rejected, AES-GCM AAD binds workspace+connection); API
error handler returns no internal messages; no provider names in core packages (lint boundary
green); production composition registers only built-in generic webhook + tracking connectors and
never provisions demo data.

## Blocked on a human

1. **GitHub Actions billing** — every job on PR #1 fails in 3–5 s with "recent account payments
   have failed or your spending limit needs to be increased". CI has **not** passed; the results
   above are local only. Fix in GitHub → Settings → Billing and plans, then re-run.
2. **Code-signing certificate** — `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD`.

## Known limitations (not defects in this scope)

- Tracking `allowedOrigins` is optional per site; production has no tracking sites wired yet. When
  the site registry moves to the database, make the allowlist mandatory.
- Sessions and rate limiters are per process; multiple API instances need a shared store.
- A sync genuinely running longer than the lease can be executed twice; ingestion is idempotent,
  so results are unaffected, but the lease should exceed the longest expected sync.
- Production API has no identity provider yet, so every workspace route returns 401 (fail closed).
- Migrations are not applied at API start; run `pnpm db:migrate` with `DATABASE_URL` first.
- The vault stores `keyVersion` but loads a single key; key rotation needs a re-encrypt job.

## Next

See `next` in [STATE.json](STATE.json).
