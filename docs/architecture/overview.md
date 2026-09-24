# AERA architecture

AERA is a Windows desktop business-intelligence product that sits **above** a small
business's existing systems (CRM, commerce/ERP, booking, website). It never replaces them and,
in the MVP, never writes to them.

## System diagram

```mermaid
flowchart LR
  subgraph Client["Windows desktop (Tauri 2)"]
    UI["React UI<br/>@aera/ui, ru i18n"]
    AC["@aera/api-client<br/>typed, no business logic"]
    UI --> AC
  end

  subgraph Sites["Client website"]
    SN["AERA tracking snippet<br/>apps/tracking (2.9 kB)"]
  end

  subgraph Providers["Business systems (1–3 per workspace)"]
    P1["CRM-like"]
    P2["Commerce / ERP-like"]
    P3["Booking-like"]
    GW["Any system via<br/>Generic Webhook"]
  end

  subgraph Cloud["AERA cloud"]
    API["apps/api (Hono)<br/>auth, membership, CORS,<br/>dashboard, billing, webhooks, tracking intake"]
    WK["apps/worker<br/>scheduled sync, retries,<br/>dead-letter"]
    RT["@aera/integration-runtime<br/>composition root, credential vault"]
    CN["connectors<br/>connector-mock, generic-webhook,<br/>aera-tracking (SDK + testkit)"]
    ING["@aera/ingestion<br/>raw envelope → dedup → drift check →<br/>normalize → out-of-order-safe upsert"]
    SEM["@aera/semantic-layer"]
    ENG["identity graph → deterministic attribution →<br/>metrics (trust classes) → data quality → insights"]
    DB[("PostgreSQL<br/>@aera/db (Drizzle)<br/>workspace-scoped")]
  end

  AC -- "HTTPS /v1 (session token)" --> API
  SN -- "POST /v1/tracking/collect" --> API
  P1 & P2 & P3 -- "signed webhooks" --> API
  RT -- "polling / reconciliation" --> P1 & P2 & P3
  GW -- "signed webhooks" --> API
  API --> RT
  WK --> RT
  RT --> CN
  RT --> ING
  ING --> DB
  API --> SEM
  SEM --> ENG
  SEM --> DB
```

## Layers and dependency rules

| Layer       | Packages                                                                                                           | May import                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| Domain      | `@aera/domain`                                                                                                     | nothing from `@aera/*`               |
| Core engine | `ingestion`, `identity`, `attribution`, `metrics`, `data-quality`, `insights`, `semantic-layer`, `db`, `contracts` | domain, `connector-sdk`, each other  |
| Connectors  | `connector-*`                                                                                                      | `connector-sdk`, domain              |
| Composition | `integration-runtime`, `apps/api`, `apps/worker`                                                                   | everything                           |
| Client      | `apps/desktop`, `@aera/ui`, `@aera/api-client`                                                                     | `contracts`, `api-client`, `ui` only |

The rules are enforced by `no-restricted-imports` in `eslint.config.js`. CI fails on a violation.

## Data flow

1. **Ingest.** Connectors emit `RawConnectorEvent`s from polling, webhooks or tracking. The
   pipeline creates a `RawIngestionEnvelope`. Its deduplication key is the provider event id,
   or else a hash of entity + event + version. Duplicates stop at this step.
2. **Validate.** Required fields from the mapping profile are checked against the raw payload
   (schema drift → `MAPPING_REQUIRED` issue, affected metrics become DEGRADED).
3. **Normalize.** The connector's pure `normalize` produces canonical envelopes. Native
   statuses are mapped through the versioned mapping profile; unmapped statuses become `unknown`
   plus a Data Quality issue.
4. **Upsert.** One canonical record per provider record per connection. An older event never
   overwrites a newer record, but its identifiers are still merged.
5. **Analyze** (per request, in the semantic layer):
   - The identity graph (union-find over deterministic identifiers and link rules) clusters
     records across connections.
   - Attribution takes the first deterministic touch; an ambiguous match counts as unattributed.
   - Resolution applies the authority policy per concept and records conflicts.
   - Metrics are computed; each metric carries a trust class, provenance, freshness and
     `null` for unknown values.
   - The Data Quality report and insight rules run on metrics only.
6. **Present.** The API maps the analysis to DTOs (`@aera/contracts`), which carry no
   credentials, raw payloads or customer PII. The desktop renders them and resolves every string
   from message keys.

## Trust classes

| Class       | Meaning                                                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| VERIFIED    | Backed by an authoritative source fact (for example, confirmed payments).                                                                             |
| ATTRIBUTED  | Joined to a channel through deterministic identifiers.                                                                                                |
| DERIVED     | Computed from other metrics (rates, coverage, net).                                                                                                   |
| DEGRADED    | A contributing connection is unhealthy or stale (>60 min), a high/critical DQ issue affects it, >5% of outcomes are unmapped, or currencies mismatch. |
| UNAVAILABLE | No connected source can provide it (`unavailableReason` says why).                                                                                    |

## Runtime topology (MVP)

- `apps/api`: Node, Hono, `127.0.0.1:8787` by default. Outside production the demo workspace is
  provisioned at boot through the real connector pipeline; in production (`AERA_ENV=production`)
  it runs on PostgreSQL with no demo data. Manual sync persists a `sync_jobs` row and returns 202.
- `apps/worker`: schedules incremental jobs into `sync_jobs` and executes claimed jobs
  (`FOR UPDATE SKIP LOCKED`). A partial unique index allows one active (queued, running or
  rate-limited) job per connection and kind. Claims hold a persisted lease, renewed after each
  page and by a periodic heartbeat (a third of the lease) while the job executes, and fenced by
  an owner token; a crashed worker's job is reclaimed when the lease expires.
  Transient failures are retried with backoff, then dead-lettered; auth and mapping failures wait
  for a person.
  Connectors are rebuilt after restart from the stored `providerKey` via `ConnectorRegistry`.
  Health endpoint on `:8788`.
- Billing: public `GET /v1/pricing` is the catalog. Checkout is refused until a payment processor
  is configured (ADR-013). Expired trials pause writes; data is kept.
- `apps/desktop`: Tauri 2 shell that talks to the API over HTTPS. The CSP allows only the API
  origin.
