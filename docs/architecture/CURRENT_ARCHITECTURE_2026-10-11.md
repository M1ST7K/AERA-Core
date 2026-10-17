# Current AERA architecture — 2026-10-11

Status: **runtime/current-main map**, not the target Blueprint.

Current functional Core production runtime after Stage 2A: `123ea488e25c02b8a20752d31f75ac5ea27188c1`.

Current `main` may be ahead by documentation-only or unreleased commits. Production state is established by deployed runtime SHA + database/smoke evidence, not by branch position.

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
    BILL[Billing authority foundation\nplans + versioned prices\nsubscriptions + items\ncheckout/payment lifecycle\nYooKassa event journal]
    CONN[Connector layer\nSDK + PRESETS\nREST + amoCRM + Generic Webhook\ntracking and integrator routes]
    INGEST[Ingestion + mapping\nraw envelopes → canonical records]
    ANALYTICS[Analytics pipeline\nidentity graph → attribution\nmetrics → data quality → insights]
    CONTRACTS[contracts + api-client\ntyped client boundary]
  end

  subgraph Data[Data / security]
    PG[(PostgreSQL\nidentity + workspaces + memberships\nconnections + mappings + sync jobs\nonboarding + TrialGrant\nbilling authority + event journal\ncanonical data + audit)]
    CREDS[Encrypted connector credentials\nAES-256-GCM\nserver-side key]
  end

  WEB -->|HTTPS through BFF| API
  DESK -->|HTTPS / typed client| API
  TG -->|webhook + Mini App| API
  TRACK -->|tracking ingest| API

  API --> AUTH
  API --> WA
  API --> ONB
  API --> BILL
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
  TRIAL -->|trial mirror only| BILL
  BILL --> PG
  WORKER --> CONN
  WORKER --> INGEST
  WORKER --> PG
  CONN --> INGEST
  CONN --> CREDS
  INGEST --> PG
  INGEST --> ANALYTICS
  ANALYTICS --> PG

  subgraph Next[Next server-authority layers]
    YK[YooKassa adapter + payment application\nprovider revalidation\nreplay-safe webhook processing]
    ENT[Effective Entitlements\nFULL / READ_ONLY / BLOCKED]
    OPS[Billing Center + Account Settings\nTeam + Admin + Notifications]
  end

  BILL -. next .-> YK
  YK -. then .-> ENT
  ENT -. then .-> OPS
```

## What is authoritative today

### Identity and session security

Current `main` owns password accounts, production email verification, password recovery, rotating access/refresh sessions, session inventory/revocation, and additive device/session metadata. Registration legal-consent evidence is durable on the canonical migration line.

### Workspace authority

Workspace authority is canonical:

- roles `owner | admin | member`;
- explicit permissions rather than rank inference;
- membership lifecycle `invited | active | suspended`;
- workspace lifecycle `active | suspended | deleted`;
- stable membership ids and lifecycle timestamps;
- fail-closed tenant guards: `authenticated session → active membership → explicit permission → active workspace`;
- `/bootstrap` returns backend-selected workspace, membership projection and effective permissions;
- OAuth callback re-checks live authority before consuming state;
- Desktop/Telegram management surfaces consume server-owned permissions/capabilities.

Frontend role names are presentation only.

### Onboarding and TrialGrant authority

Stage 1B is canonical and production-confirmed:

- persistent `workspace_onboarding`;
- fixed anti-abuse grantee subject;
- connection success alone cannot start trial;
- only a finalized non-disconnected business sync in `succeeded/partial` with `records_fetched > 0` produces `FIRST_INTEGRATION_ACTIVATED`;
- that DB transition atomically activates onboarding and attempts one immutable 7-day TrialGrant;
- unique grantee/workspace/sync-job constraints make retries/multi-workspace abuse fail closed;
- bootstrap exposes `eligible | active | expired | consumed_elsewhere` using server time and without leaking another workspace grant.

Frontend connect/test/redirect state is not a trial authority.

### Billing authority foundation

Stage 2A is canonical and production-confirmed:

- canonical plans: START / BUSINESS / PRO;
- versioned monthly base prices: 2,990 / 6,990 / 14,990 RUB;
- durable subscription lifecycle: NONE / TRIALING / ACTIVE / PAST_DUE / GRACE_PERIOD / CANCELED / EXPIRED;
- durable subscription items for BASE_PLAN, paid CRM_SLOT capacity and AI_REQUEST_PACK packs;
- integration slot price authority models one paid unit (`unit_slots=1`); selected quantity is separate; per plan (`PLAN_ADDON_LIMITS`) Start may add up to 1 CRM and 1 AI request pack (`unit_requests=500`), Business up to 6 and 6, Pro is open-ended (sanity bound 999), so a lower plan never reaches the next plan's allowance;
- since migration 0017 (2026-10-16) one extra CRM and one +500 AI request pack cost 349 RUB/month each; plans include Start 1 CRM/500 AI requests, Business 3/1 500, Pro 10/5 000 (`PLAN_TERMS`); a paid checkout sets the workspace business-connection limit to plan + extra CRMs (operator-granted workspaces keep theirs);
- AI requests are metered per workspace and period (paid period, else UTC month) in `ai_request_usage`; each answered Telegram question spends one;
- analysis (numbers, insights, data quality) ignores disconnected sources and the records they brought in;
- base-only checkout uses selected slot quantity 0;
- durable CheckoutAttempt, Payment, PaymentAttempt and YooKassa webhook event journal;
- workspace/idempotency/provider uniqueness and one-open-checkout constraints are enforced in PostgreSQL;
- provider payment id is required;
- webhook event identity/payload is immutable while processing state is replayable;
- TrialGrant may mirror into TRIALING, but cannot downgrade an existing paid ACTIVE subscription.

**Important limitation:** the current runtime does **not** yet call YooKassa, create provider payments, process real payment webhooks into paid state, or expose paid-state lifecycle APIs. The durable authority exists; provider application is Stage 2B.

A payment/success redirect is not and will not become a paid-state authority.

### Integrations and ingestion

Runtime catalog is PRESETS. Native/provider connectors, Generic Webhook, integrator-backed presets, durable sync jobs, mapping and canonical ingestion are current product behavior. `marketing_performance` is ingestible; expanded marketing KPI/evidence remains later.

### Persistence

PostgreSQL is the durable operational store. Current canonical chain includes:

- `0014_workspace_authority_lifecycle.sql`
- `0015_onboarding_trial_grant.sql`
- `0016_billing_authority_foundation.sql`

Fresh PostgreSQL 16 verification applied all **17 migrations through `0016`**. Production PostgreSQL is also confirmed at **17 migrations**.

Stage 2A production smoke confirms:

- 9 billing tables;
- canonical START/BUSINESS/PRO price rows;
- 0 integration-slot price rows (seeded by migration 0017);
- `unit_slots` model and base-only checkout shape checks;
- required non-null provider payment identity;
- payment/checkout/webhook rows initially zero.

## Current limitation / next authority boundary

The next missing authority is **Stage 2B: YooKassa adapter + replay-safe payment application**.

It must enforce:

1. credentials/config remain server-side;
2. checkout amount is resolved only from canonical server price rows;
3. provider payment creation is idempotent;
4. incoming webhook is journaled before commercial mutation;
5. provider payment object/state is re-fetched/revalidated before applying state;
6. duplicates/replays are safe;
7. provider/webhook state is source of truth;
8. success/return URL remains UX only;
9. Entitlements remain a separate later resolver.

## Next authority order

1. YooKassa adapter + payment application.
2. Effective Entitlements.
3. Billing Center + Account Settings.
4. Team / Admin / Notifications.
5. Desktop projections over the server-owned model.
6. Blueprint v2 Signals → Evidence → Investigations → Ask AERA.
7. Marketing KPI/evidence layer.

## Release evidence

Workspace authority PR #52 is production-confirmed through `0014`.

Stage 1B PR #54 deployed runtime `d3401b8b92801db920d52d7b150a07ab0babc450`, production DB through `0015`.

Stage 2A PR #55:

- gated head `e6dda8127815faa126955169d08c1b8d0513d5c3`;
- merge/deployed runtime `123ea488e25c02b8a20752d31f75ac5ea27188c1`;
- domain/db typecheck PASS;
- repo Prettier PASS;
- root ESLint PASS;
- billing authority tests 12/12 PASS;
- fresh PostgreSQL 16 `0000→0016` PASS, migration count 17;
- schema↔migration parity PASS;
- rollback image + compressed DB backup created before production migration;
- production `0016` migration PASS;
- exact deployed SHA health PASS;
- API + worker healthy;
- production billing schema/catalog smoke PASS;
- temporary gate directory removed after deploy; rollback artifacts retained.

GitHub Actions still has an infrastructure failure mode where hosted jobs can terminate before steps/runner allocation. Those runs are neither green evidence nor code failures.

## Rules

- `main` is the only source for new code/migrations.
- Legacy/conflict-heavy PRs are salvage references only.
- Frontends never become authority for auth, trial, billing or entitlements.
- Trial starts only from database-owned FIRST_INTEGRATION_ACTIVATED.
- Provider payment state outranks redirect state.
- Webhook events are journaled before commercial mutation.
- Provider state is revalidated before applying paid-state transitions.
- Tenant access fails closed.
- Zero-step Actions is infrastructure failure, not release evidence.
- Production state is exact deployed SHA + health/schema smoke, not branch position.
