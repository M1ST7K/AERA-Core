# Handoff

## Latest: corrective verification pass on PR #1

Verified head: `cd0235f` (38 corrective commits by other authors, merged) plus the fixes below,
including the additional checks from the second review comment (items 11–14). The FK-ordering fix (item 2) landed independently on both sides; the merge keeps the remote version and its tests. Local
verification is green; **GitHub Actions has not run** (see blockers).

### Commands and results (local, Linux, Node 22, pnpm 10.33.3, Rust 1.98.1)

| Command                                                                               | Result                                              |
| ------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `pnpm install --frozen-lockfile`                                                      | ok, lockfile up to date                             |
| `pnpm format:check`                                                                   | ok (was failing on 10 files at `d85914b`)           |
| `pnpm lint`                                                                           | ok, 0 warnings                                      |
| `pnpm typecheck`                                                                      | ok (was failing in `@aera/worker` at `d85914b`)     |
| `pnpm test`                                                                           | 13 files, 194 tests passed (was 1 file failing)     |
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
   connection row it references. Now connection first, credential second, rollback on failure
   (fixed independently here and upstream in `527ec30`; the merge keeps the upstream code).
   PGlite regression tests in `store-parity.test.ts`, checked against raw tables across all
   tenants, not only through the workspace-scoped repository:
   - `creates FK-bound encrypted credentials only after the connection exists`: a new connection
     through `IntegrationRuntime.addConnection` leaves exactly 1 `connections` row and 1
     `connector_credentials` row, the ciphertext does not contain the secret, and a fresh vault
     with the same key decrypts it.
   - `a real database failure on the credential insert leaves no orphan connection`: PostgreSQL
     rejects the credential insert (FK violation `23503`); afterwards there are 0 connection rows,
     0 credential rows and no `connection_created` audit entry.
   - `rolls back a just-created connection when credential persistence fails`: a vault-level
     failure leaves 0 rows as well.
   - With the old ordering restored, the suite fails at demo provisioning with the FK violation.
3. **Prettier** — 10 files unformatted.
4. **Queue race: double execution** — `enqueueSyncJob` did check-then-upsert; a concurrent
   scheduler could reset a claimed `running` job to `queued`. Now an insert-only path
   (superseded by the coalescing enqueue in item 11).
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

### Additional checks (second review comment)

11. **Scheduler accumulated jobs across buckets — fixed.** `scheduleDurableSyncs` only deduplicated
    by `scheduled:<connection>:<bucket>`, so a rate-limited or slow connection gained one job per
    interval. Enqueue is now `insertSyncJobUnlessPending`: if the connection already has a
    `queued`, `running` or `rate_limited` job of the same kind, that job is returned
    (`created: false`) and nothing is inserted. In Postgres the check and insert run in one
    transaction under `pg_advisory_xact_lock(hashtext('sync_jobs:<ws>:<conn>:<kind>'))`, so
    concurrent API and worker processes cannot both insert. Different kinds (incremental vs
    reconciliation) stay independent.
    Tests: `%s: pending sync work for a connection is coalesced, never piled up` (PostgreSQL and
    memory), `a rate-limited connection gets no new job per interval…` (10 buckets → 0 new jobs),
    and the PostgreSQL worker test (later buckets add nothing while pending; only finished
    connections get the next bucket's job).
12. **Repeated manual Sync clicks — fixed by the same change.** Each click used to insert a new
    `manual_<uuid>` job. Now a click while a sync is pending returns the pending job id (audited
    with `coalesced: true`), and only a newly created job triggers the demo in-process drain.
    Tests: `repeated sync clicks while a sync is pending return the same job` (2 sequential + 3
    concurrent clicks → one job). An in-process burst of 50 concurrent clicks against the demo API
    created exactly 1 job. Live against `pnpm dev:api`, clicks spaced apart each get a new job
    only because the previous one already finished (the demo drains within milliseconds).
13. **Tracking sites after restart — kept fail-closed, allowlist made mandatory.** Production
    composes `trackingSites: new Map()`, so every site key is rejected (400) before any database
    access, including after a restart; nothing is derived from memory. The gap was that a site
    without `allowedOrigins` accepted every origin; `allowedOrigins` is now required and an empty
    list accepts no origin (403, also for requests without `Origin`). Production tracking stays
    disabled until site keys and allowlists are persisted. Tests: `without persisted site
configuration (production), tracking intake stays closed`, `a site with an empty origin
allowlist accepts no origin`.
14. **Stale fields on reclaimed jobs — fixed.** A claim only set `state` and `startedAt`; a
    reclaimed `rate_limited` job kept its old `finishedAt`, `durationMs`, `errorCode` and
    `nextRetryAt`, and `runSync` did not clear `nextRetryAt` either. Claiming now resets all four
    (`claimedSyncJob`, same SQL in Postgres) and counts a re-claim of a `rate_limited` or
    abandoned `running` job as a retry (`retryCount + 1`). Tests: the `claims due queued and
rate-limited jobs…` PGlite test now asserts the reset fields and `retryCount` 2 → 3; the worker
    test asserts the crash-reclaimed job has `retryCount` 1.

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

- Production tracking intake is disabled (empty site map) until site keys and origin allowlists
  are persisted; that persistence is a feature for a later phase, not part of this pass.
- Coalescing means a click during a running sync does not queue a follow-up run; events that
  arrive after the run started are picked up by the next scheduled incremental sync.
- Sessions and rate limiters are per process; multiple API instances need a shared store.
- A sync genuinely running longer than the lease can be executed twice; ingestion is idempotent,
  so results are unaffected, but the lease should exceed the longest expected sync.
- Production API has no identity provider yet, so every workspace route returns 401 (fail closed).
- Migrations are not applied at API start; run `pnpm db:migrate` with `DATABASE_URL` first.
- The vault stores `keyVersion` but loads a single key; key rotation needs a re-encrypt job.

## Next

See `next` in [STATE.json](STATE.json).
