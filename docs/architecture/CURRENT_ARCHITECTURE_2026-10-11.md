# Current AERA architecture — 2026-10-11

Status: **runtime/current-main map**, not the target Blueprint.

This document intentionally separates what exists on the current production line from authority layers that still need to be reconciled from legacy Blueprint work. It must be updated whenever a boundary below changes.

```mermaid
flowchart TB
  subgraph Clients[Client surfaces]
    WEB[AERA Website\nNext.js + same-origin BFF\nseparate repository]
    DESK[Windows Desktop\nTauri + React]
    TG[Telegram Bot + Mini App]
    TRACK[AERA Tracking\nweb events]
  end

  subgraph Core[Core runtime — M1ST7K/AERA]
    API[apps/api\nHono HTTP API\nproduction composition]
    WORKER[apps/worker\ndurable sync jobs]

    AUTH[@aera/auth + identity\npassword auth\nemail verification\npassword reset\nrotating sessions\ndevice metadata]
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
  API --> CONN
  API --> ANALYTICS
  API <--> CONTRACTS
  API --> PG
  API --> CREDS

  WORKER --> CONN
  WORKER --> INGEST
  WORKER --> PG
  CONN --> INGEST
  CONN --> CREDS
  INGEST --> PG
  INGEST --> ANALYTICS
  ANALYTICS --> PG

  subgraph Next[Not yet canonical on current main]
    WA[Workspace authority v2\nmember lifecycle + permission matrix\nworkspace lifecycle]
    ONB[Backend onboarding + TrialGrant]
    BILL[Billing + YooKassa\nsubscription + payments + webhook authority]
    ENT[Effective Entitlements\nFULL / READ_ONLY / BLOCKED]
    OPS[Account Settings + Team\nAdmin + Notifications]
  end

  WA -. next .-> ONB
  ONB -. then .-> BILL
  BILL -. then .-> ENT
  ENT -. then .-> OPS
```

## What is authoritative today

### Identity and session security

Current `main` owns password accounts, production email verification, password recovery, rotating access/refresh sessions, session inventory/revocation, and additive device/session metadata. Registration legal-consent evidence is also durable on the current migration line.

### Integrations and ingestion

The runtime connector catalog is `PRESETS`. Native/provider connectors, Generic Webhook, integrator-backed presets, durable sync jobs, mapping and canonical ingestion are part of the current product. `marketing_performance` is ingestible; ROAS/CAC calculations are a later analytics slice.

### Canonical business data and analytics

Tenant-scoped canonical records feed identity/attribution, metrics, data quality and insights. Desktop and Telegram consume projections from the API; they are not data authorities.

### Persistence

PostgreSQL is the durable operational store. The current global migration line is authoritative; legacy Blueprint migration numbers are not. At the time of this map the chain includes `0013_auth_session_metadata.sql`.

## Important current limitation: workspace authority is still legacy-shaped

The current schema/domain still contains `workspace_role = owner | admin | viewer`, a composite `(workspace_id, user_id)` membership identity, no membership lifecycle state, and no canonical workspace lifecycle status. `packages/domain/src/workspace.ts` still exposes rank-based `roleAllows()`.

That is why the next implementation stage is **Workspace authorization & lifecycle** rather than Billing. Billing must not be rebuilt on top of an ambiguous tenant authority.

## Next authority order

1. Workspace membership / permission matrix / workspace lifecycle.
2. Backend-owned onboarding + one-time `TrialGrant` trigger.
3. Billing foundation + YooKassa webhook authority.
4. Effective Entitlements.
5. Billing Center + Account Settings.
6. Team / Admin / Notifications.
7. Desktop projections over the server-owned model.
8. Blueprint v2 Signals → Evidence → Investigations → Ask AERA.

## Rules

- `main` is the only source for new code and migrations.
- Legacy PRs #4, #17 and #18 are closed salvage references only.
- Frontends never become the source of truth for auth, trial, billing or entitlements.
- A zero-step Actions run is infrastructure failure, not release evidence.
- Production state is established by exact deployed SHA + health/smoke evidence, not by Git branch position.
