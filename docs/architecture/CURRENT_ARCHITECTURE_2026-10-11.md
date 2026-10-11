# Current AERA architecture — 2026-10-11

Status: **runtime/current-main map**, not the target Blueprint.

Current Core main after workspace-authority merge: `29fdc2453e7fb89fa84c6324e8e2a54b739f26ea`.

This document separates what is canonical on current `main` from the next server-authority layers. Update it whenever a boundary below changes.

```mermaid
flowchart TB
  subgraph Clients[Client surfaces]
    WEB[AERA Website\nNext.js + same-origin BFF\nseparate repository]
    DESK[Windows Desktop\nTauri + React\nserver-owned permissions]
    TG[Telegram Bot + Mini App\nserver capability projection]
    TRACK[AERA Tracking\nweb events]
  end

  subgraph Core[Core runtime — M1ST7K/AERA]
    API[apps/api\nHono HTTP API\nproduction composition]
    WORKER[apps/worker\ndurable sync jobs]

    AUTH[@aera/auth + identity\npassword auth\nemail verification\npassword reset\nrotating sessions\ndevice metadata]
    WA[Workspace authority\nowner / admin / member\nexplicit permissions\nactive membership + workspace lifecycle]
    CONN[Connector layer\nSDK + PRESETS\nREST + amoCRM + Generic Webhook\ntracking and integrator routes]
    INGEST[Ingestion + mapping\nraw envelopes → canonical records]
    ANALYTICS[Analytics pipeline\nidentity graph → attribution\nmetrics → data quality → insights]
    CONTRACTS[contracts + api-client\ntyped client boundary]
  end

  subgraph Data[Data / security]
    PG[(PostgreSQL\nusers + sessions + workspaces + memberships\nconnections + mappings + sync jobs\ncanonical data + audit + consent + reset state)]
    CREDS[Encrypted connector credentials\nAES-256-GCM\nserver-side key]
  end

  WEB -->|HTTPS through BFF| API
  DESK -->|HTTPS / typed client| API
  TG -->|webhook + Mini App| API
  TRACK -->|tracking ingest| API

  API --> AUTH
  API --> WA
  API --> CONN
  API --> ANALYTICS
  API <--> CONTRACTS
  API --> PG
  API --> CREDS

  WA --> PG
  WORKER --> CONN
  WORKER --> INGEST
  WORKER --> PG
  CONN --> INGEST
  CONN --> CREDS
  INGEST --> PG
  INGEST --> ANALYTICS
  ANALYTICS --> PG

  subgraph Next[Next server-authority layers]
    ONB[Backend onboarding state\nTrialGrant + one-time trigger]
    BILL[Billing + YooKassa\nsubscription + payments + webhook authority]
    ENT[Effective Entitlements\nFULL / READ_ONLY / BLOCKED]
    OPS[Billing Center + Account Settings\nTeam + Admin + Notifications]
  end

  WA --> ONB
  ONB -. then .-> BILL
  BILL -. then .-> ENT
  ENT -. then .-> OPS
```

## What is authoritative today

### Identity and session security

Current `main` owns password accounts, production email verification, password recovery, rotating access/refresh sessions, session inventory/revocation, and additive device/session metadata. Registration legal-consent evidence is durable on the current migration line.

### Workspace authority

Workspace authority is now canonical on `main`:

- roles are `owner | admin | member`;
- permissions are explicit rather than inferred from rank;
- membership lifecycle is `invited | active | suspended`;
- workspace lifecycle is `active | suspended | deleted`;
- memberships have stable ids and lifecycle timestamps;
- tenant guards fail closed through `authenticated session → active membership → explicit permission → active workspace`;
- `/bootstrap` returns the backend-selected workspace, membership projection and effective permissions;
- OAuth callback re-checks live authority before consuming its state nonce;
- Desktop management surfaces consume server-owned permissions;
- Telegram manual sync uses `integrations.manage`, and Mini App controls consume a server capability instead of role-name inference.

Frontend role names are presentation only. They are not a security boundary.

### Integrations and ingestion

The runtime connector catalog is `PRESETS`. Native/provider connectors, Generic Webhook, integrator-backed presets, durable sync jobs, mapping and canonical ingestion are part of the current product. `marketing_performance` is ingestible and store parity is covered; the expanded marketing KPI/evidence layer remains a later slice.

### Canonical business data and analytics

Tenant-scoped canonical records feed identity/attribution, metrics, data quality and insights. Desktop and Telegram consume projections from the API; they are not data authorities.

### Persistence

PostgreSQL is the durable operational store. The current global migration line is authoritative; legacy Blueprint migration numbers are not. The chain now includes `0014_workspace_authority_lifecycle.sql`.

Fresh PostgreSQL 16 verification from an empty database applied all 15 migrations through `0014` and verified the canonical role/lifecycle enums, membership id primary key, unique workspace/user membership and status indexes.

## Current limitation / next authority boundary

Workspace authority is no longer the blocker. The next missing server-owned authority is **onboarding + trial state**.

Onboarding must become durable backend state, and TrialGrant must be one-time/anti-abuse. The 7-day trial starts only after the first business integration is activated and real data has been received. No client redirect or local UI state may grant trial access.

Billing starts only after this onboarding/trial boundary is canonical, so subscription/payment logic is not built on ambiguous activation state.

## Next authority order

1. Backend-owned onboarding + one-time `TrialGrant` trigger after first successful business integration/data receipt.
2. Billing foundation + YooKassa webhook authority.
3. Effective Entitlements.
4. Billing Center + Account Settings.
5. Team / Admin / Notifications.
6. Desktop projections over the server-owned model.
7. Blueprint v2 Signals → Evidence → Investigations → Ask AERA.
8. Marketing KPI/evidence layer.

## Release evidence for workspace authority

PR #52 was merged into main as `29fdc2453e7fb89fa84c6324e8e2a54b739f26ea` after a resource-limited VPS gate:

- 26/26 workspace packages typechecked;
- API authority flow: 30/30 tests;
- permission matrix + Telegram capability: 7/7 tests;
- store-v01 + marketing parity: 10/10 tests;
- tenant store parity: 26/26 tests;
- PostgreSQL migrations from empty database through `0014`: pass, 15 migrations;
- root ESLint: pass;
- changed code/JSON Prettier: pass;
- Desktop production build: pass;
- Tracking build: pass.

GitHub Actions currently has an infrastructure defect where `ubuntu-latest` jobs terminate before steps are allocated (`steps=[]`, `runner_id=0`). Those runs are neither green evidence nor code failures.

## Rules

- `main` is the only source for new code and migrations.
- Legacy/conflict-heavy PRs are salvage references only; PR #51 is closed and superseded by merged PR #52.
- Frontends never become the source of truth for auth, trial, billing or entitlements.
- Provider payment webhook outranks payment redirect state.
- Tenant access fails closed.
- A zero-step Actions run is infrastructure failure, not release evidence.
- Production state is established by exact deployed SHA + health/smoke evidence, not by Git branch position.
