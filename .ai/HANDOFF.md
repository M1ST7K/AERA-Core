# Handoff

## Timeweb AERA VPS — 2026-09-26

User authorized a replacement in SPB-3 at 1,575 RUB/month. `aera-spb-01`
(ID `9203861`, IPv4 `83.222.9.76`) was ordered with Ubuntu 24.04,
1 vCPU, 2 GB RAM, 30 GB NVMe, public IPv4, and the AERA-only SSH public key.
It also reached provider status **Ошибка при запуске**; SSH host key scan closed
before key exchange. For a short time finance listed both servers at **2,915
RUB/month**. During subsequent browser checks a deletion notice appeared for
`aera-spb-01` and it disappeared from both server and paid-service lists. Finance
returned to **1,340 RUB/month** for the Amsterdam server, with 1,339 RUB balance.
The user explicitly chose to keep the Amsterdam server pending Timeweb's answer.
No SSH identity/host check, OS setup, database, DNS, or application deployment
occurred on the SPB server. Provider ticket `12724375` concerns the Amsterdam
fault; request provider resolution and billing adjustment before another order.

Account `wh975503`, project `2968327`, server `aera-dev-01` (ID `9203671`)
was paid and provisioned in Amsterdam at IPv4 `5.129.224.16`. Configuration: Ubuntu 24.04,
1 vCPU, 2 GB RAM, 30 GB NVMe, public IPv4, 1,340 RUB/month. New AERA SSH public key
is shown in provider history as added. Provider status is **Ошибка при запуске**;
TCP/22 opens but SSH closes before key exchange. Provider reboot/reinstall controls are disabled.
No SSH session, account setup, Docker installation, database, endpoint or AERA deployment
has occurred. Resolve provider VM start faults before proceeding. Avoid ordering
another server while both remain billed.

## Infrastructure isolation — 2026-09-26 (supersedes earlier deploy instructions)

Deployment is blocked pending a verified dedicated AERA VPS. Legacy IP is forbidden.
New Windows AERA-only key and inactive SSH template created; no old private keys read,
no server connection, no deploy, and no Cosmoexpert changes. Guarded deploy now requires
root-owned VPS identity, account/path/DNS and isolated resolved Compose checks.
See [audit and provisioning requirements](../docs/runbooks/infrastructure-isolation.md).

## Latest: v0.1 real product — desktop shell on PR #3

Branch `cursor/aera-real-product-v01` (PR #3, base `main`). Canonical task: `.ai/TASK.md`.
Do **not** merge until Windows NSIS install → real login → REST → mapping → durable sync →
restart → second source is demonstrated on an exact SHA (HOME-PC / native Windows).

### HOME-PC verification update — 2026-09-25

- **NSIS install → launch: complete.** The unsigned Windows installer built from the current desktop application tree installed successfully with exit code 0 into the isolated smoke path `E:\AERA-tools\AERA-installed-smoke`. The installed `aera-desktop.exe` launched from that path, opened an AERA WebView2 window, and remained responsive against the production HTTPS configuration. Evidence: `docs/ui-screenshots/2026-09-25/14-nsis-installed-production.png`.
- **Foundation release gate with real PostgreSQL: complete at `738a789`.** `scripts/verify-foundation.sh --release` ran with fresh disposable PostgreSQL database `aera_gate_738a789_realpg` on `127.0.0.1:55432`: format, lint, typecheck, **448/448 tests with 0 skipped**, **227/227 connector tests**, desktop build, and tracking build all passed.
- **Windows Credential Manager primitive: verified natively at `09af21a`.** HOME-PC ran `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings`, and the Windows-only `windows_credential_manager_roundtrip_uses_isolated_target` test. The test writes/reads/deletes a synthetic token using the same `CredWriteW` / `CredReadW` / `CredDeleteW` path as the app, but under a PID-scoped test target so the real refresh-token target is untouched; cleanup left 0 test targets.
- **Reusable Windows native gate: published at `43d0c5e`.** `pnpm verify:windows-native:release` passed on the clean published SHA: desktop production build, Rust fmt, clippy with `-D warnings`, all native unit/doc tests, and Credential Manager cleanup. The gate is wired into both the unsigned Windows build workflow and the signed release workflow. Local Git OAuth lacked `workflow` scope, so the identical verified tree was published through the authorized GitHub connector; local and remote tree SHA were both `b2bc2d7f07f38ce9eaf91dda3050443aa77cf110` before HOME-PC was reset to the remote commit.
- **Desktop bundle secret scan: clean.** The exact CI pattern found no `whsec_`, `demo-token`, `AERA_CREDENTIALS_KEY`, or PEM private-key material in `apps/desktop/dist` or `apps/tracking/dist`.
- **Route splitting is verified.** Secondary desktop routes load on demand; the initial JS chunk is ~446 kB instead of ~599 kB, while canonical route capture and 55 viewport checks remain green.
- **Still open:** real production login through the installed app, refresh-token restore after a real authenticated full process restart, REST test/sample/mapping/activation, durable sync/reconcile, and the second live source on the same native install. The underlying Windows Credential Manager primitive is now verified independently, but remote automation still refuses credential-entry actions, so the authenticated E2E steps are not claimed as verified.
- **Production build traceability hardening is committed at `738a789` but not yet deployed to the VPS.** Production API/worker now require `AERA_BUILD_SHA` and expose the deployed commit in health. The currently reachable HTTPS API still returns the older health payload without `commitSha`; HOME-PC has no working SSH credential for `213.171.12.246`, so no deployment claim was made.

Current verified JS/foundation gate SHA: `738a7893df39e61360e5084395f8fe16b0f1fef6`.
The Windows installer install/launch smoke is complete; authenticated native E2E is still open.

- Production auth UI (register / login / logout / session restore path).
- Refresh token: Windows Credential Manager via Tauri `session_*` commands; access token
  memory-only; never `localStorage`. Non-Windows Tauri builds no-op the store.
- Workspace onboarding with expected business sources 1–3, editable later by the owner.
- Universal REST wizard (test → sample → map → statuses → review → activate) and connection
  detail with versioned mapping impact + confirm.
- Real dashboard empty-state when no business source is connected (no fictional KPIs).
  Home `summary` always lists expected and verified paid revenue separately (`null` ≠ 0).
- Russian catalog for the new flows; ADRs 013/014; ADR-001 amended.

### Commands and results (local, Linux, Node 22, pnpm 10.33.3)

| Command                                                                               | Result                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`                                                                   | ok                                                                                                                                                                                                 |
| `pnpm lint`                                                                           | ok, 0 warnings                                                                                                                                                                                     |
| `pnpm typecheck`                                                                      | ok (24 packages)                                                                                                                                                                                   |
| `pnpm test`                                                                           | 25 files, **406 passed**, 4 skipped (real-PostgreSQL + CI guard). Postgres was not listening on this VM.                                                                                           |
| `pnpm test:contracts`                                                                 | 6 files, **216 passed**                                                                                                                                                                            |
| `pnpm build:desktop`                                                                  | ok (`dist/assets/index-*.js` 445 kB gzip 135 kB)                                                                                                                                                   |
| `pnpm build:tracking`                                                                 | ok (`dist/aera.js` 2.9 kB)                                                                                                                                                                         |
| client bundle secret grep (`ci.yml` pattern)                                          | clean                                                                                                                                                                                              |
| `cargo fmt --check` (src-tauri)                                                       | ok                                                                                                                                                                                                 |
| `cargo clippy --locked` (Linux host)                                                  | not run: this VM lacks `gdk-3.0` / WebKit GTK.                                                                                                                                                     |
| `pnpm tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis` | **ok**, unsigned `AERA_0.1.0_x64-setup.exe` (1.3 MiB). SHA-256 `9ecd188f8b95e458f16d9d5036432ba6fc0253c422b05768e653829052e9713f`. Source SHA `c0b1275`. Not signed; install/launch still HOME-PC. |

Manual desktop smoke (Vite `http://127.0.0.1:1420` + `pnpm dev:api`): register/login,
workspace «Салон на Ленина», empty overview (planned 2 sources, no demo numbers), REST
wizard type + connection step, integrations empty, settings + security note. Chrome
initially failed fetch until CORS allowed `x-aera-client`, PATCH, `http://127.0.0.1:1420`,
and `Cross-Origin-Resource-Policy` was disabled on the API (desktop is a different origin).

Two-source revenue separation remains covered by `apps/api/src/acceptance.test.ts` (30000 vs
27000, never 57000) — API + worker, not yet a second live REST host from the Windows app.

### Still required before v0.1 is sellable

1. ✅ Install + launch the unsigned NSIS build on HOME-PC — completed on the isolated installed smoke copy.
2. End-to-end against the real HTTPS API: real login, test connection, sample, mapping, durable
   initial sync, dashboard reconcile, and a full app restart with Credential Manager session restore.
3. Second source on that same native install; expected vs verified revenue must remain separate.
4. ✅ Real PostgreSQL concurrency suite (`AERA_TEST_DATABASE_URL`) — re-verified in the `738a789`
   foundation gate with 448/448 tests and zero skipped tests.
5. Record the exact E2E-verified product SHA after steps 2–3. GitHub-hosted Actions stay manual-only.
6. Produce and verify a signed Windows release before calling the installer production-ready.

---

## Previous: corrective verification pass on PR #1

Verified head: this branch after merging `825442c` (upstream lease/retry commits `ad89386`,
`825442c` and the earlier 38 corrective commits up to `cd0235f`), plus the fixes below,
including the additional checks from the second review comment (items 11–14) and the
production-queue requirements from the fourth (items 15–18) and the stale-worker fencing
follow-up from the fifth on head `825442c` (items 19–20) and the periodic lease heartbeat from
the sixth (item 21), the CI real-PostgreSQL service from the seventh (item 22), and atomic
connection creation from the eighth (item 23), and atomic business-source slots from the
ninth (item 24). The earlier compensating-delete path (item 2) is replaced by a single
transaction that also enforces the 3-business-source entitlement. Local verification is
green; **GitHub Actions has not run** (see blockers). Use `pnpm verify:foundation` (with
`AERA_TEST_DATABASE_URL` set) as the local gate. Optionally `pnpm verify:foundation:status`
publishes that result as commit status `aera/foundation-local` (requires authenticated `gh`,
does not replace Actions).

### Commands and results (local, Linux, Node 22, pnpm 10.33.3, Rust 1.98.1)

| Command                                                                                                                          | Result                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `pnpm install --frozen-lockfile`                                                                                                 | ok, lockfile up to date                                                                    |
| `pnpm format:check`                                                                                                              | ok (was failing on 10 files at `d85914b`)                                                  |
| `pnpm lint`                                                                                                                      | ok, 0 warnings                                                                             |
| `pnpm typecheck`                                                                                                                 | ok (was failing in `@aera/worker` at `d85914b`)                                            |
| `pnpm test`                                                                                                                      | 15 files, 240 passed, 4 skipped (real-PG suite + CI guard); SHA `58beca3`                  |
| `AERA_TEST_DATABASE_URL=postgres://…/aera_race pnpm test` (local PostgreSQL 16.15)                                               | not re-run this pass (covered by verify:foundation)                                        |
| CI env emulation / `pnpm verify:foundation` with `AERA_TEST_DATABASE_URL=postgres://aera_ci:aera_ci@localhost:5432/aera_ci_race` | SHA `ff0fafe`; 15 files, 242 passed, 0 skipped; contracts 97; desktop + tracking builds ok |
| `pnpm verify:foundation:status`                                                                                                  | opt-in; posts `aera/foundation-local` via `gh api`; see item 24                            |
| `actionlint` 1.7.12 on `.github/workflows/*.yml`                                                                                 | clean                                                                                      |
| `pnpm test:contracts`                                                                                                            | 3 files, 97 tests passed                                                                   |
| `AERA_PGLITE_DIR=/tmp/fresh-… pnpm db:migrate` (fresh directory)                                                                 | ok, migrations 0000–0004 applied                                                           |
| `DATABASE_URL=postgres://…/aera_fresh pnpm db:migrate` (fresh PostgreSQL 16.15 DB)                                               | ok, 5 migrations; `lease_owner` + both new indexes                                         |
| `pnpm build:desktop` / `pnpm build:tracking`                                                                                     | ok (`dist/aera.js` 2.9 kB)                                                                 |
| client bundle secret grep (same pattern as `ci.yml`)                                                                             | clean                                                                                      |
| `cargo fmt --check` / `cargo clippy --locked -- -D warnings` (in `src-tauri`)                                                    | ok                                                                                         |
| `pnpm tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis`                                            | ok, unsigned `AERA_0.1.0_x64-setup.exe` (see STATE)                                        |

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
5. **Jobs stuck in `running`** — a worker crash left claimed jobs running forever. First fixed
   with a `startedAt` cutoff; replaced by the persisted lease in item 15. `startInitialSync`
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
    (`created: false`) and nothing is inserted. The advisory lock used first is replaced by a
    unique constraint (item 18). Different kinds (incremental vs reconciliation) stay independent.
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
    (`claimedSyncJob`, same SQL in Postgres). Since item 16, `retryCount` counts attempts that
    failed transiently or were abandoned (a rate-limit pause is not counted). Tests: the `claims
due queued and rate-limited jobs…` PGlite test asserts the reset fields; the worker test asserts
    the crash-reclaimed job has `retryCount` 1.

### Production queue reliability (fourth review comment)

Merged with the parallel upstream commits `ad89386` / `825442c`, which added a
`lease_expires_at` column, a timer-based lease heartbeat and retry-then-dead-letter after the run.
Upstream's migration `0003_regular_wild_child` (enum value `dead_lettered`, `lease_expires_at`) is
kept byte-for-byte because it may already be applied somewhere. The code keeps this pass's
implementation, which is a superset: a fencing token, per-page renewal instead of a timer, and
the unique index. Upstream's worker retry test is ported to it. One semantic difference:
`retryCount` counts rescheduled attempts, so a job dead-lettered on attempt 2 of 2 has
`retryCount` 1; upstream's version also incremented it on dead-letter.

Schema: migration `0004_sync_job_fencing_active_unique` adds `sync_jobs.lease_owner`, the partial
unique index `sync_jobs_one_active_idx` and a due-lookup index. For existing databases it first
gives `running` rows without a lease the previous implicit lease (`started_at + 30 min`); these
include rows from direct runs, which had none under `0003`. It then cancels duplicate active rows
(keeps a running one, else the oldest; the rest become `cancelled` / `COALESCED`), otherwise the
unique index could not be built. Test: `migration 0004 on a database with legacy sync jobs`
(migrates to `0003`, inserts legacy rows, then applies `0004`).

15. **Crash after claim — persisted lease with heartbeat and fencing.** `claimSyncJobs({limit, at,
leaseUntil, leaseOwner})` writes `lease_expires_at` and a per-claim fencing token
    `lease_owner` (`<host>:<pid>:<uuid>` in the worker). Any worker reclaims a `running` job only
    once its persisted lease has expired; the persisted lease is the only source of truth. `runSync`
    renews the lease after every provider page (`DEFAULT_SYNC_POLICY.leaseMs` = 10 min) and, since
    item 21, also on a heartbeat timer. Every write of a leased job is `updateLeasedSyncJob(job, owner)`, which only applies
    `WHERE state = 'running' AND lease_owner = owner`. So a stalled worker that lost its lease stops
    with `SyncLeaseLostError`, without ingesting its page, moving the cursor or overwriting the new
    holder. Direct `runtime.sync` runs (demo provisioning) also hold a lease. Tests
    (`sync-queue.test.ts`, PGlite and memory): `a worker that crashes after claiming does not leave
the job running forever` (not reclaimed at lease − 1 ms, reclaimed at expiry, stale token
    rejected), `a long sync renews its lease after every page…`, `a stalled worker that lost its
lease cannot overwrite the new holder or move the cursor`; also the worker PGlite test.
16. **Transient failures — durable retry with backoff, then dead-letter.** The in-run loop that
    retried up to 5 times with zero delay is gone. On `PROVIDER_UNAVAILABLE` or an unexpected
    (non-connector) error, the job goes back to `queued` with `retryCount + 1` and `nextRetryAt`
    set by exponential backoff with jitter (`decideRetry`; 30 s base, 30 min cap). On attempt
    `maxAttempts` (5) it becomes `dead_lettered`. A job whose lease expired `maxAttempts` times (a
    poison job that keeps killing workers) is dead-lettered with warning `ABANDONED_BY_WORKER`
    instead of being run again. `RATE_LIMITED` waits for Retry-After in `rate_limited` and does not
    use up attempts. Auth (`AUTH_*`) and mapping (`MAPPING_*`) errors end in `auth_required` or
    `mapping_required` with the connection `action_required`, and are never retried. A missing
    connector or undecryptable credentials end in `failed` (configuration). Dead-lettered and failed
    jobs are not active, so later scheduled or manual syncs are not blocked. Tests: `retries a
transient provider failure with backoff, then dead-letters it`, `retries an unexpected error and
a later attempt recovers`, `AUTH_EXPIRED / AUTH_REVOKED / MAPPING_REQUIRED needs a person…`,
    `waits out rate limits without using up retry attempts`, `a job whose holders keep dying is
dead-lettered…`.
17. **One active sync per connection + kind, including manual clicks and direct runs.** This
    covers enqueue (scheduler and API, from item 11), `saveSyncJob` (throws
    `ActiveSyncJobExistsError`) and direct `runtime.sync` (throws instead of starting a parallel
    run). Test: `keeps one active sync per connection and kind, including direct runs and bursts`
    (20 concurrent enqueues from separate repositories → 1 job).
18. **Cross-process races — unique constraint.** `sync_jobs_one_active_idx` is a unique index on
    `(workspace_id, connection_id, kind) WHERE state IN ('queued','running','rate_limited')`, so
    the database refuses a second active job regardless of application code. Enqueue is `INSERT …
ON CONFLICT DO NOTHING`, then it reads the conflicting job. If that job finished in between,
    the insert is retried. Claims stay `FOR UPDATE SKIP LOCKED`; lease renewals and outcome writes
    are single conditional `UPDATE`s. Tests: `packages/db/src/sync-jobs.test.ts`. PGlite covers the
    raw-SQL `23505` for each active state and the migration on legacy duplicate rows. A real
    PostgreSQL suite (enabled by `AERA_TEST_DATABASE_URL`, run locally on PostgreSQL 16.15) covers
    40 concurrent enqueues from two connection pools → exactly 1 job, and 12 concurrent claims from
    two pools → no job handed out twice.
19. **Stale-claimant fencing (fifth review, head `825442c`).** Each claim writes a fresh
    `lease_owner` token (`${workerId}:${randomUUID()}`, column added by migration `0004`; `0003`
    is kept unchanged). `renewSyncJobLease` and every outcome write (`updateLeasedSyncJob`:
    succeeded, queued retry, dead_lettered, auth/mapping, rate_limited) are one conditional
    `UPDATE … WHERE state='running' AND lease_owner=<token>`; zero rows → `false` →
    `SyncLeaseLostError`. Reclaim needs an expired lease; there is no `startedAt` age rule. Test
    (PGlite + memory): `fences a stale claimant: A claims, lease expires, B reclaims; A cannot
renew or write, B completes` — A's renew is rejected, A's succeeded/retry/dead-letter writes
    are rejected and B's running row is unchanged, `runtime.sync` with A's job throws
    `SyncLeaseLostError` without calling the connector or moving the cursor, then B completes
    and A is still fenced afterwards.
20. **Advisory-lock enqueue coalescing restored.** The merge had dropped upstream's
    `pg_advisory_xact_lock(hashtext('sync_jobs:<workspace>:<connection>:<kind>'))`. Enqueue now
    takes that lock in its transaction before `INSERT … ON CONFLICT DO NOTHING`; the unique index
    stays as the backstop. Covered by the burst test and the real-PG 40-enqueue race.
21. **Periodic fenced lease heartbeat (sixth review).** Connectors have no request timeout or
    `AbortSignal`, so with per-page renewal only, one healthy provider call (or ingestion of one
    page) longer than `leaseMs` let another worker reclaim a job whose worker was alive. While a
    claimed job executes, `runSync` now also renews every `leaseHeartbeatMs(leaseMs)` =
    `leaseMs / 3`, floor 1 s, capped at `leaseMs / 2` (200 s for the 10 min default).
    - The beat calls the same `renewSyncJobLease(jobId, leaseOwner, until)`, so it cannot extend a
      newer holder's lease. Beats never overlap.
    - A renewal answering "not yours" marks the run lost (sticky) and stops the timer. The run
      stops with `SyncLeaseLostError` at the next safe boundary: after the provider call, before
      the cursor moves, before a failure is recorded on the connection, before the outcome write.
    - A renewal that throws (database blip) is logged and retried on the next beat; the persisted
      lease decides.
    - The timer is `unref`'d, stopped and awaited before the outcome write, and cleared again in
      `finally` on every exit path. Process death stops renewal, so the lease expires and the job
      is reclaimed as before.
    - No SDK or provider API changed.
      Tests (`sync-queue.test.ts`, PGlite and memory, fake `setInterval` only):
    - `keeps the lease of a live worker through one provider call longer than leaseMs`: one call
      spans 4 beats (80 s > 60 s lease); a claim by `w2` after the original deadline gets nothing;
      the original run then succeeds and moves the cursor; no timer is left.
    - `a heartbeat after reclaim does not extend the new holder's lease and the run stops`: `w2`
      reclaims, `w1`'s beat is rejected, no further beats, the page boundary stops without another
      renewal, `w2`'s lease and the cursor are unchanged.
    - `clears the heartbeat when the run fails`, and the interval formula.
    - The stale-owner fencing tests from items 15 and 19 are unchanged and pass.
22. **CI runs the real-PostgreSQL race suite (seventh review).** `ci.yml` `checks` had run
    `pnpm test` without `AERA_TEST_DATABASE_URL`, so `packages/db/src/sync-jobs.test.ts` skipped
    the two-pool race suite and CI would never have exercised the database-level concurrency
    guarantee.
    - The job now has a `postgres:16` service container: job-scoped and discarded after the run,
      no secrets, no paid infrastructure. Its dedicated database `aera_ci_race` (user
      `aera_ci`) exists only for this suite, which drops and recreates `public` and `drizzle`.
      Health check: `pg_isready -U aera_ci -d aera_ci_race` every 5 s, up to 20 retries; the job
      timeout goes from 20 to 25 min.
    - The normal `pnpm test` step runs with `AERA_TEST_DATABASE_URL` pointing at the service and
      `AERA_REQUIRE_REAL_PG=1`. The new guard test `real PostgreSQL requirement` fails the run if
      the URL is missing, so the suite cannot be skipped silently again.
    - The PGlite `db:migrate` step is unchanged.
    - Local validation: `actionlint` 1.7.12 is clean on all workflows. The CI environment was
      reproduced on local PostgreSQL 16.15 (same role, database and variables): 233 passed,
      0 skipped. With `AERA_REQUIRE_REAL_PG=1` and no URL, the guard fails as intended.
    - **Not validated on GitHub:** the service container itself has not started on a real runner,
      because Actions is still billing-blocked.
23. **Atomic connection creation (eighth review, final foundation hardening).** Compensating
    `saveConnection` → `vault.put` → `removeConnection` closed ordinary failures but left a
    crash window after the connection insert. Creation is now one repository operation.
    - `CredentialVault.seal` encrypts in memory (AES-256-GCM, AAD bound to workspace+connection)
      and returns a `StoredConnectorCredential`. The key never enters the DB or logs.
      `put` reuses `seal` for later rotation.
    - `WorkspaceRepository.createConnectionBundle` inserts the connection (plain INSERT, no
      upsert), the sealed credential, and the `connection_created` audit under the repository
      workspace. Tenant checks apply to connection and credential; `providerKey` must match;
      `connection.id` must equal `credential.connectionId`. Drizzle does this in one
      `db.transaction`. The memory store has the same all-or-nothing contract.
    - `IntegrationRuntime.addConnection` seals first, then calls only `createConnectionBundle`,
      then `bindConnector`. There is no compensating-delete path.
    - Tests in `store-parity.test.ts` (PGlite raw SQL counts and memory parity):
      - success: exactly 1 connection + 1 credential + 1 `connection_created` audit; a fresh
        vault decrypts.
      - sealed credential with a mismatched `connectionId`: transaction rolls back, 0/0/0.
      - encryption failure before the transaction: 0/0/0.
      - duplicate connection id: existing row is not overwritten; no extra credential/audit.
    - Queue reliability, connectors, and provider-agnostic boundaries were not changed.
24. **Atomic business-source entitlement (ninth review).** `addConnection` still does a
    fast `listConnections` + `assertCanAddBusinessConnection` check, but two concurrent
    requests could both see 2/3 and both insert. The authoritative check is now inside
    `createConnectionBundle`, in the same transaction as the connection, credential and
    audit:
    - Business creates take `pg_advisory_xact_lock(hashtext('aera:business-source-slots:' || workspace_id))`.
    - After the lock, the workspace `maxBusinessConnections` is re-read and business
      connections are counted. `count >= max` throws domain `EntitlementError`
      (`ENTITLEMENT_EXCEEDED`) and rolls back all three rows.
    - The committed business `position` is `max(existing business position)+1` under that
      lock; the caller-computed position is ignored.
    - Auxiliary connections do not take the lock or consume a slot. The same provider may
      be connected more than once, within the slot limit.
    - The memory store uses a per-workspace serial queue with the same checks.
    - Tests: PGlite + memory sequential 0→1→2→3, 4th fails leaving 3/3/3, auxiliary still
      allowed; memory 20-way race after seeding 2 yields exactly one winner at position 3;
      real PostgreSQL two-pool 20-way race in `sync-jobs.test.ts` yields one winner, three
      business rows, unique positions {1,2,3}, no partial loser rows.
    - `saveConnection` is update-only (memory + Drizzle). A missing id throws
      `ConnectionUpdateError` `CONNECTION_NOT_FOUND` and does not insert. id, workspaceId,
      kind, providerKey and createdAt cannot change (`IMMUTABLE_CONNECTION_FIELD`), so an
      auxiliary source cannot be flipped to business to bypass the slot check. Health and
      display metadata updates used by sync still work. New connections must use
      `createConnectionBundle`. PGlite + memory regression tests cover insert-bypass,
      kind-flip, createdAt mutation, and a successful health write. **The 3-source
      invariant is closed at the repository boundary.**
    - Local gate: `pnpm verify:foundation` runs format, lint, typecheck, test, contracts,
      desktop and tracking builds, prints the git SHA at start and end, sets
      `AERA_REQUIRE_REAL_PG=1` when `AERA_TEST_DATABASE_URL` is set, and refuses a dirty
      worktree only with `--release` or `AERA_VERIFY_RELEASE=1`.
    - Opt-in GitHub status (billing-independent PR check): `pnpm verify:foundation:status`
      (`tools/ci/verify-and-status.sh`). Requires an authenticated `gh` CLI **before**
      any status is posted. It publishes context `aera/foundation-local` on
      `repos/<owner>/<repo>/statuses/<sha>` (pending, then success/failure). The commit
      must already exist on GitHub (push first) and the worktree must be clean. The
      publisher always runs `verify:foundation --release` and refuses a detached HEAD.
      `pnpm verify:foundation` stays usable without `gh`.
      Future HOME-PC native Tauri/NSIS smoke should use context `aera/windows-native`
      (not implemented in this pass). A Cursor cloud-agent `gh` session may be an
      integration token without `statuses:write` (HTTP 403); the script then exits
      before claiming a published result. Run the command from a user `gh` login
      that can write commit statuses.

Mutation checks (each change reverted after the run):

- Removing `lease_owner = <token>` from renew and outcome writes fails the new A/B fencing test
  on PGlite ("expected true to be false": the stale renew is accepted).
- Dropping `sync_jobs_one_active_idx` makes the real-PG race create 40 jobs.
- Removing the fencing condition fails the crash and stalled-worker tests.
- Removing the per-page lease renewal fails the long-sync and stalled-worker tests.
- Making the heartbeat callback a no-op fails both heartbeat run tests (PGlite and memory).
- Removing `lease_owner = <token>` from `renewSyncJobLease` fails the stale-heartbeat test.
- Not clearing the heartbeat timer fails the long-call and failed-run tests (timer left behind).

Reviewed with no change needed: tenant scoping of credentials/jobs (every query filters
`workspace_id`, cross-workspace writes rejected, AES-GCM AAD binds workspace+connection); API
error handler returns no internal messages; no provider names in core packages (lint boundary
green); production composition registers only built-in generic webhook + tracking connectors and
never provisions demo data.

## Blocked on a human

1. **GitHub Actions billing** — every job on PR #1 fails in 3–5 s with "recent account payments
   have failed or your spending limit needs to be increased" (re-checked 2026-09-24 on runs
   35983376331 / 35983376372, 35985145862 / 35985145999, 35986897127 / 35986897135, and
   35992264871 / 35992264988, and 35995358651 / 35995358656 after the business-slot commits: unchanged). CI has **not** passed; the results above are local
   (Cursor cloud VM) only. Fix in GitHub → Settings → Billing and plans, then re-run.
2. **Code-signing certificate** — `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD`.

## Known limitations (not defects in this scope)

- Production tracking intake is disabled (empty site map) until site keys and origin allowlists
  are persisted; that persistence is a feature for a later phase, not part of this pass.
- Coalescing means a click during a running sync does not queue a follow-up run; events that
  arrive after the run started are picked up by the next scheduled incremental sync.
- Sessions and rate limiters are per process; multiple API instances need a shared store.
- A worker whose event loop is blocked, or which cannot reach the database, for longer than the
  lease (10 min) loses the job to another worker, which repeats that page. The first worker's
  results are discarded by fencing and ingestion is idempotent. A slow but live provider call no
  longer causes this (item 21). Connectors still have no request timeout; adding one would change
  the SDK, which was out of scope.
- `saveSyncJob` is an unfenced upsert for rows nobody holds (creation, tests, admin fixes). Code
  running under a lease must use `renewSyncJobLease` / `updateLeasedSyncJob`.
- The legacy in-memory `JobQueue` + `syncHandlers` path is kept for generic queue unit tests only;
  production runs `DurableSyncWorker`.
- Locally, the real-PostgreSQL race suite still runs only when `AERA_TEST_DATABASE_URL` is set.
  CI sets it and requires it (item 22), but CI has not run yet because of billing.
- Production API has no identity provider yet, so every workspace route returns 401 (fail closed).
- Migrations are not applied at API start; run `pnpm db:migrate` with `DATABASE_URL` first.
- The vault stores `keyVersion` but loads a single key; key rotation needs a re-encrypt job.

## Next

### AERA UI and functional audit, 2026-09-27

See `AERA_AUDIT_2026-09-27.txt` for observed behavior, fixed items, and remaining acceptance work. The current working tree contains frontend corrections for empty states, source capacity, synthetic self-test entry, connection status, search, account disable dialog, REST source forms and impact acknowledgement, and legibility. Local desktop build, format, lint, typecheck, and 230 connector contract tests passed. The full `pnpm check` reached the general Vitest run without a result and was stopped; it is not a green full test gate. These changes have not been installed as a signed native build. The existing `.ai` and CI changes were present before this audit work and have been preserved.

Additional UI work: KPI cards disclose source names, freshness, trust and unavailable reason; metrics tied to a legacy AERA Self-Test name get a provisional synthetic warning. The shell no longer clips at 910 CSS px (1366×768 at 150% equivalent), and sidebar navigation scrolls. Browser UI verified the dashboard disclosure, overview layout, settings navigation and connection cards at that size. API acceptance passed 13/13 and sequential core tests passed 218 with 4 skipped. A separate browser REST fixture run was blocked by the local API CORS origin; automatic review rejected extending that origin, so it was not counted as UI acceptance.

The overview edit grid no longer switches to one column at a 1011 CSS px content width: its narrow breakpoint is now 720 px. Browser inspection showed side-by-side widget positions unchanged when opening the widget library. Sidebar material now uses translucent glass CSS and an inline SVG light ribbon, visually checked on the running demo overview. Desktop build, lint and typecheck passed after this change; native EXE remains old.

See `next` in [STATE.json](STATE.json).
