# Current AERA architecture — 2026-10-11

Status: **runtime/current-main map**, not the target Blueprint.

Current functional Core production runtime after Stage 1B: `d3401b8b92801db920d52d7b150a07ab0babc450`.

Current `main` may be ahead by documentation-only commits. Production state is established by deployed runtime SHA + database/smoke evidence, not by branch position.

```mermaid
flowchart TB
  subgraph Clients[Client surfaces]
    WEB[AERA Website\nNext.js + same-origin BFF\nseparate repository]
    DESK[Windows Desktop\nTauri + React\nserver-owned permissions/state]
    TG[Telegram Bot + Mini App\nserver capability projection]
    TRACK[AERA Tracking\nweb events]
  end

  subgraph Core[Core runtime — M1ST7K/AERA]
    API[apps/api\nHono HTTP API\nproduction composition]
    WORKER[apps/worker\ndurable sync jobs]

    AUTH[@aera/auth + identity\npassword auth\nemail verification\npassword reset\nrotating sessions\ndevice metadata]
    WA[Workspace authority\nowner / admin / member\nexplicit permissions\nactive membership + workspace lifecycle]
    ONB[Onboarding authority\nserver-owned workspace progress\nFIRST_INTEGRATION_ACTIVATED]
    TRIAL[Immutable TrialGrant\n7 days\none grant per grantee\nappend-only evidence]
    CONN[Connector layer\nSDK + PRESETS\nREST + amoCRM + Generic Webhook\ntracking and integrator routes]
    INGEST[Ingestion + mapping\nraw envelopes → canonical records]
    ANALYTICS[Analytics pipeline\nidentity graph → attribution\nmetrics → data quality → insights]
    CONTRACTS[contracts + api-client\ntyped client boundary]
  end

  subgraph Data[Data / security]
    PG[(PostgreSQL\nidentity + workspaces + memberships\nconnections + mappings + sync jobs\nonboarding + TrialGrant\ncanonical data + audit)]
    CREDS[Encrypted connector credentials\nAES-256-GCM\nserver-side key]
  end

  WEB -->|HTTPS through BFF| API
  DESK -->|HTTPS / typed client| API
  TG -->|webhook + Mini App| API
  TRACK -->|tracking ingest| API

  API --> AUTH
  API --> WA
  API --> ONB
  API --> CONN
  API --> ANALYTICS
  API <--> CONTRACTS
  API --> PG
  API --> CREDS

  WA --> PG
  WA --> ONB
  ONB --> PG
  ONB --> TRIAL
  TRIAL --> PG
  WORKER --> CONN
  WORKER --> INGEST
  WORKER --> PG
  CONN --> INGEST
  CONN --> CREDS
  INGEST --> PG
  INGEST --> ANALYTICS
  ANALYTICS --> PG

  subgraph Next[Next server-authority layers]
    BILL[Billing + YooKassa\nsubscription + payments + webhook authority]
    ENT[Effective Entitlements\nFULL / READ_ONLY / BLOCKED]
    OPS[Billing Center + Account Settings\nTeam + Admin + Notifications]
  end

  TRIAL -. activation basis .-> BILL
  BILL -. then .-> ENT
  ENT -. then .-> OPS
```

## What is authoritative today

### Identity and session security

Current `main` owns password accounts, production email verification, password recovery, rotating access/refresh sessions, session inventory/revocation, and additive device/session metadata. Registration legal-consent evidence is durable on the current migration line.

### Workspace authority

Workspace authority is canonical on `main`:

- roles are `owner | admin | member`;
- permissions are explicit rather than inferred from rank;
- membership lifecycle is `invited | active | suspended`;
- workspace lifecycle is `active | suspended | deleted`;
- memberships have stable ids and lifecycle timestamps;
- tenant guards fail closed through `authenticated session → active membership → explicit permission → active workspace`;
- `/bootstrap` returns the backend-selected workspace, membership projection and effective permissions;
- OAuth callback re-checks live authority before consuming its state nonce;
- Desktop and Telegram management surfaces consume server-owned permissions/capabilities.

Frontend role names are presentation only. They are not a security boundary.

### Onboarding and TrialGrant authority

Stage 1B is canonical and production-confirmed:

- `workspace_onboarding` persists server-owned onboarding progress;
- the anti-abuse subject (`grantee_user_id`) is fixed from the active owner that creates onboarding state;
- a business connection may advance onboarding to `business_connection_connected`, but **cannot** start trial;
- only a finalized non-disconnected **business** sync in `succeeded/partial` with `records_fetched > 0` can produce `FIRST_INTEGRATION_ACTIVATED`;
- that database transition atomically moves onboarding to `activated` and attempts the one-time 7-day TrialGrant;
- unique grantee/workspace/sync-job constraints make retry and multi-workspace abuse fail closed;
- TrialGrant evidence is append-only and does not disappear when operational workspace data is deleted;
- `/v1/bootstrap` exposes only a read projection: `eligible | active | expired | consumed_elsewhere`;
- expiry is derived from server time;
- when trial was consumed in another workspace, bootstrap reports only `consumed_elsewhere` and never leaks that other grant's provenance.

Frontend connect/test/redirect state is not a trial authority.

### Integrations and ingestion

The runtime connector catalog is `PRESETS`. Native/provider connectors, Generic Webhook, integrator-backed presets, durable sync jobs, mapping and canonical ingestion are part of the current product. `marketing_performance` is ingestible and store parity is covered; the expanded marketing KPI/evidence layer remains a later slice.

### Canonical business data and analytics

Tenant-scoped canonical records feed identity/attribution, metrics, data quality and insights. Desktop and Telegram consume projections from the API; they are not data authorities.

### Persistence

PostgreSQL is the durable operational store. The current global migration line is authoritative; legacy Blueprint migration numbers are not. The chain now includes `0015_onboarding_trial_grant.sql` after `0014_workspace_authority_lifecycle.sql`.

Fresh PostgreSQL 16 verification from an empty database applied all **16 migrations through `0015`**. Focused PGlite authority tests also verify no-data/auxiliary rejection, first grant, exact 7-day duration, retry idempotency, append-only evidence, and second-workspace anti-abuse.

Production PostgreSQL is also confirmed at **16 migrations**. Stage 1B backfilled onboarding state for 5 existing workspaces and created **0 retroactive TrialGrant rows**, preserving the rule that trial starts only from a future qualifying activation event.

## Current limitation / next authority boundary

Workspace authority and onboarding/trial authority are no longer blockers. The next missing server-owned authority is **Billing + YooKassa**.

Billing must treat the provider webhook as paid-state source of truth. Checkout/success redirect remains UX only. Subscription state, payment attempts, webhook journal and integration capacity must be durable before any Billing Center UI becomes authoritative.

## Next authority order

1. Billing foundation + YooKassa webhook authority.
2. Effective Entitlements.
3. Billing Center + Account Settings.
4. Team / Admin / Notifications.
5. Desktop projections over the server-owned model.
6. Blueprint v2 Signals → Evidence → Investigations → Ask AERA.
7. Marketing KPI/evidence layer.

## Release evidence

Workspace authority PR #52 was merged as `29fdc2453e7fb89fa84c6324e8e2a54b739f26ea` and confirmed in production with migration `0014`.

Stage 1B PR #54 was merged as squash commit `d3401b8b92801db920d52d7b150a07ab0babc450`. Exact-head gate evidence before merge:

- domain/contracts/db/api typecheck: pass;
- repo-config Prettier on changed supported files: pass;
- root ESLint: pass;
- onboarding/TrialGrant authority: 6/6 tests;
- bootstrap onboarding projection: 3/3 tests;
- API regression: 4 files / 33 tests;
- fresh PostgreSQL 16 migrations `0000 → 0015`: pass, 16 migrations.

Production release evidence after PR #54:

- deployed API/worker runtime SHA: `d3401b8b92801db920d52d7b150a07ab0babc450`;
- API and worker healthy on the same candidate image;
- public and loopback health both report the exact deployed SHA;
- production migration count: 16;
- `workspace_onboarding` rows after non-granting backfill: 5;
- `trial_grants` rows immediately after migration: 0;
- append-only TrialGrant trigger and sync activation trigger present;
- unauthenticated `/v1/bootstrap` still fails closed with HTTP 401;
- recent API/worker fatal/uncaught log scan: 0;
- rollback image + compressed database backup were created before `0015` and retained;
- temporary gate directories were removed after deploy and the deploy checkout remained clean.

GitHub Actions currently has an infrastructure defect where `ubuntu-latest` jobs terminate before steps are allocated (`steps=[]/null`, empty runner). Those runs are neither green evidence nor code failures.

## Rules

- `main` is the only source for new code and migrations.
- Legacy/conflict-heavy PRs are salvage references only.
- Frontends never become the source of truth for auth, trial, billing or entitlements.
- Trial starts only from the database-owned `FIRST_INTEGRATION_ACTIVATED` transition.
- Provider payment webhook outranks payment redirect state.
- Tenant access fails closed.
- A zero-step Actions run is infrastructure failure, not release evidence.
- Production state is established by exact deployed SHA + health/smoke evidence, not by Git branch position.
