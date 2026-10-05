# AERA Phase 12 — Security & Resilience Hardening Audit

Status: **STATIC REVIEW COMPLETE / RUNTIME EVIDENCE REQUIRED**  
Date: 2026-10-05  
Blueprint: `docs/product/AERA_PRODUCT_LOGIC_BLUEPRINT_V1.md` Phase 12

This document is the review ledger for the final Blueprint v1 hardening phase. It deliberately separates **controls that exist in code** from **controls that have executed successfully on the exact merge candidate**.

A control is not considered release evidence merely because a test or CI step exists. The exact Phase 12 head must execute the gate successfully before release.

## 1. Threat model and trust boundaries

Primary protected assets:

- user identity, sessions and account recovery;
- workspace membership and authorization boundaries;
- CRM/provider credentials;
- imported CRM/booking/payment data;
- billing/subscription/payment state;
- notification delivery state;
- admin/support control-plane authority;
- release/signing material.

Primary untrusted inputs:

- browser/Desktop HTTP requests;
- workspace ids and object ids supplied by clients;
- connector/provider payloads;
- connector webhooks;
- payment-provider webhooks;
- tracking intake;
- notification action URLs and delivery-provider responses;
- retry/replay/concurrent execution;
- deployment/runtime environment variables.

Critical trust boundaries:

1. Desktop/Web → API.
2. API session → workspace membership.
3. Workspace → workspace-bound repository.
4. API/worker → encrypted provider credentials.
5. Provider webhook → normalized durable payment/integration event.
6. Platform ADMIN/SUPPORT → customer tenant data.
7. Worker claim → durable job/notification completion.
8. CI/release runner → production artifact.

## 2. Phase 12 checklist

| Blueprint hardening area | Existing control / evidence in code | Phase 12 addition | Static verdict | Runtime evidence still required |
| --- | --- | --- | --- | --- |
| Security audit | Auth/session hardening, production fail-closed config, secret vault, strict CORS, request/body limits, internal action URLs, platform-role separation | This threat/control ledger | REVIEWED | Full CI + production configuration acceptance |
| Tenant isolation | Workspace-bound repositories, server-side membership resolution, foreign workspace returns 404 | `apps/api/src/hardening.test.ts` cross-tenant read/mutation matrix using two ordinary users and two workspaces | COVERED STATICALLY | Execute test on exact head; real PostgreSQL tenant-isolation acceptance remains desirable |
| Payment failures | Provider-authoritative state, amount/currency checks, lifecycle ordering, checkout recovery | Existing billing/payment suites inventoried into this phase | COVERED STATICALLY | Exact-head suite + real PSP sandbox acceptance |
| Webhook replay | Signed webhook validation, durable event ids, duplicate handling, provider lifecycle watermark | Existing concurrent/duplicate/late-event tests inventoried | COVERED STATICALLY | Exact-head suite + provider sandbox replay acceptance |
| Concurrency | DB uniqueness/advisory locks, sync leases/fencing, notification delivery claims, team capacity locks | Phase 11 notification claim fencing retained; existing race suites are mandatory Phase 12 evidence | COVERED STATICALLY | Real PostgreSQL race suite must execute |
| Integration failures | Retry/dead-letter/degraded/auth-required states, secret-safe connector runtime | Existing integration acceptance/error tests inventoried | COVERED STATICALLY | Exact-head connector/integration suite |
| Access control | Centralized workspace permissions, owner/admin/member matrix, separate platformRole | Cross-tenant negative matrix added; existing Team/Admin tests remain required | COVERED STATICALLY | Exact-head API flow |
| Backup/restore | Previously missing as executable evidence | `tooling/hardening/postgres-backup-restore.mjs`: real `pg_dump` → empty restore DB → `pg_restore` → data/schema verification | IMPLEMENTED STATICALLY | CI PostgreSQL step must execute successfully |
| Load test | Previously missing | `tooling/hardening/api-load-smoke.mjs`: authenticated concurrent HTTP mix with zero-error and p95 gate | BASELINE IMPLEMENTED | CI load smoke must execute; production-like capacity test before broad rollout |
| Release gate | Existing migration/type/test/build/Rust gates | CI now includes backup/restore + authenticated load smoke | DEFINED | No GitHub Actions run is currently accepted as exact-head evidence |

## 3. Security findings by boundary

### 3.1 Identity and sessions

Controls:

- passwords are never stored directly;
- email verification and reset tokens are single-use hashed values;
- refresh-token rotation detects reuse;
- security-sensitive auth changes append durable audit events;
- password/email/account-block events enqueue mandatory security notifications best-effort after the mutation, so notification-provider failure cannot falsify the auth result;
- production auth configuration fails closed when required provider/security keys are absent or reused across cryptographic purposes.

Residual risk:

- Desktop browser PKCE remains an explicit Blueprint v1 identity compatibility gap. It must not be misreported as complete merely because password/session flows are hardened.
- Real Resend/provider acceptance is still required.

### 3.2 Tenant isolation and horizontal privilege escalation

Controls:

- tenant data access is exposed through repositories bound to one workspace;
- API authorization resolves membership server-side from the authenticated session;
- foreign/unknown workspace access intentionally returns `404` rather than revealing existence;
- members/admins/owners receive distinct permissions; owner-only billing authority is not inherited by workspace admins;
- suspended membership fails closed.

Phase 12 negative matrix:

- attacker and victim are ordinary users, not platform admins;
- each owns a separate workspace;
- attacker `/me` and `/bootstrap` projections may contain only the attacker workspace;
- attacker is denied victim analytics, integrations, billing, team and entitlement reads;
- attacker is denied victim workspace update, team invitation and sync mutation;
- the victim workspace is re-read through its scoped repository to prove the rejected mutation produced no state change.

Residual risk:

- the new matrix is memory-runtime/API evidence. Real-PostgreSQL store parity and existing DB isolation/race suites must execute on the exact candidate.

### 3.3 Secrets and connector egress

Controls:

- provider credentials remain server-side and are encrypted at rest;
- credential AAD binds the secret to workspace + connection identity;
- client responses and bundle checks reject known secret patterns;
- production uses independent credentials/security-hash/web-proxy keys;
- REST connector egress is governed by an allow-list policy and fails configuration validation before runtime when invalid.

Residual risk:

- infrastructure/KMS rotation procedure and production secret rotation drill are operational evidence, not proven by static code review.

### 3.4 Payments and provider webhooks

Controls already present in the canonical stack:

- backend is the authority for quote/amount/currency;
- checkout attempts are idempotent and constrained to one open checkout per workspace;
- provider success callback does not activate a subscription by itself;
- signed/normalized webhook processing is durable and replay-safe;
- duplicate and concurrent webhook delivery is tested;
- amount mismatch is rejected;
- a late failure cannot override a newer successful provider lifecycle state;
- failed webhook events can be replayed from stored provider input rather than fabricated input.

Residual risk:

- production PSP credentials/adapter are intentionally not configured on the canonical stack, therefore sandbox/provider acceptance remains outside static evidence.

### 3.5 Jobs, retries and exactly-once business effects

Controls:

- sync work uses durable jobs, pending-job dedupe and leases;
- leased sync writes are fenced by lease ownership;
- Team capacity has atomic storage-level protection;
- notification rows are deduplicated by user + dedupe key;
- notification delivery uses a unique per-claim lease owner so a stale overlapping tick cannot complete a later reclaim;
- external notification send uses a stable provider idempotency key per notification.

Residual risk:

- no general-purpose domain-event outbox exists yet. Current critical domains protect their own effects with dedicated durable/idempotent mechanisms. A future outbox should be introduced only with a concrete cross-domain atomicity requirement, not as a Phase 12 rewrite.

### 3.6 Admin and support authority

Controls:

- platform `ADMIN` / `SUPPORT` authority is separate from workspace OWNER/ADMIN;
- public/customer flows cannot self-elevate platform role;
- SUPPORT is read-only;
- ADMIN mutations require explicit reason and append audit;
- operator UI is outside customer workspace context.

Residual risk:

- support impersonation is intentionally absent. It must remain absent until a separately designed short-lived, visibly bannered, fully audited support-session model exists.

### 3.7 Notifications

Controls:

- security notifications cannot be disabled;
- notification actions accept only internal AERA paths, preventing notification-driven open redirects;
- delivery is durable, retryable and bounded;
- stale worker completions are fenced;
- provider-side idempotency suppresses duplicate external sends across retries/reclaims.

Residual risk:

- real delivery-provider acceptance and bounce/complaint operational handling remain runtime/operations work.

## 4. Backup / restore gate

Command:

```bash
pnpm test:hardening:backup
```

The gate requires a disposable PostgreSQL database in `DATABASE_URL` (or `AERA_HARDENING_DATABASE_URL`) and PostgreSQL client tools.

It:

1. writes a unique probe row into a dedicated temporary probe table;
2. creates a custom-format `pg_dump` backup;
3. creates an empty disposable restore database;
4. restores the full backup with `pg_restore`;
5. proves the unique row survived;
6. proves the canonical `workspaces` table exists after restore;
7. drops the restore database and removes the probe from the source in cleanup.

This validates backup readability and restoration into an empty database. It is not a substitute for the production backup schedule, retention policy, off-host storage, encryption, RPO/RTO target or periodic operator drill.

## 5. Load smoke gate

Command:

```bash
pnpm test:hardening:load
```

Default CI profile:

- 240 authenticated requests;
- concurrency 24;
- mixed read workload over bootstrap, dashboard, revenue, sources, data quality, insights and connections;
- zero failed responses allowed;
- p95 must be <= 2000 ms on the CI runner.

The script can target an external environment with `AERA_LOAD_BASE_URL` + `AERA_LOAD_TOKEN`; otherwise it starts the local API in test/demo mode and measures real HTTP requests through the Node server.

This is a deterministic regression/load smoke, not a final capacity benchmark. Before broad production rollout, run a production-like profile against staging with representative tenant data volume and define explicit saturation/error-budget targets.

## 6. Exact release gate for Blueprint v1

The candidate is release-eligible only when the exact commit successfully executes all of the following:

1. repository/deploy-contract checks;
2. format/lint/typecheck;
3. fresh PGlite migrations through current;
4. fresh PostgreSQL migrations through current;
5. PostgreSQL backup/restore gate;
6. full unit/integration suite including real-PG race tests;
7. Blueprint API flow including Phase 12 tenant negative matrix;
8. authenticated API load smoke;
9. connector contract suite;
10. Desktop + tracking builds and client-bundle secret scan;
11. Rust fmt/clippy/tests where applicable;
12. Windows NSIS release build and production smoke on the actual release artifact.

A missing, skipped, zero-step or red job is a failed gate, not an implicit pass.

## 7. Open blockers before production-ready status

- GitHub Actions has not yet produced accepted exact-head runtime evidence for the stacked Blueprint candidate.
- Desktop PKCE remains incomplete.
- Real email-provider acceptance remains incomplete.
- Real payment-provider sandbox/production acceptance remains unavailable until the PSP adapter/configuration is intentionally enabled.
- Production-like capacity testing with representative data volume is still required beyond the deterministic CI load smoke.
- Backup schedule, retention, off-host copy, encryption and restore-drill ownership are operational controls and must be defined before production launch.

Until these are closed, Phase 12 may be described as **implemented/static hardening with executable gates**, not production-ready.
