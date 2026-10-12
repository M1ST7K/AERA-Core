# ADR-019: External ingestion is durably quarantined while product writes are blocked

Status: **Accepted for policy/foundation; runtime enforcement deferred until durable capture exists**  
Date: 2026-10-13

## Context

Stage 3B1/3B2 applies server-owned effective product access to authenticated analytics and integration surfaces. Two external ingestion paths remain intentionally deferred:

- signed provider webhooks;
- public AERA tracking intake.

They cannot safely reuse an authenticated route guard. A provider or browser may not retry rejected delivery, while continuing canonical writes during commercial `BLOCKED` access would bypass the product-write boundary.

The current ingestion model already has `RawIngestionEnvelope` metadata and PostgreSQL processing states (`pending`, `processed`, `failed`, `dead_lettered`, `duplicate`). However, the current runtime does **not** provide a durable quarantine boundary:

1. connector webhook/tracking handlers produce `RawConnectorEvent`s;
2. `ingestEvents()` creates an in-memory `pending` envelope;
3. normalization/canonical upsert happens before the envelope is persisted;
4. the repository receives only the later processed/failed envelope;
5. `payloadReference` is currently a deterministic reference string; no durable payload-store implementation is composed before processing.

Therefore a commercial check inserted before normalization today would either lose accepted events or depend on provider retries. Neither is acceptable.

## Decision

External ingestion uses a three-disposition contract after transport authentication/validation and workspace/connection resolution:

### 1. `PROCESS`

Use when:

- workspace onboarding is not yet `activated`; or
- effective product access permits writes (`FULL`).

The event proceeds through the normal ingestion pipeline.

Pre-activation processing is required because a first successful business sync/event must remain able to advance server-owned onboarding and create the first eligible TrialGrant.

### 2. `QUARANTINE`

Use when the workspace is activated and product writes are denied by commercial state (`BLOCKED`; future `READ_ONLY` also denies ingestion writes unless an explicit later ADR says otherwise).

A quarantined delivery must:

- persist the minimized raw payload durably before AERA acknowledges successful receipt;
- persist raw-envelope metadata with a replayable non-canonical status;
- perform **no canonical record upsert**, mapping mutation, onboarding activation, analytics mutation or connection-success mutation;
- preserve the existing workspace-scoped deduplication key;
- be replayable idempotently after product writes become allowed again;
- never expose raw payloads to desktop/web clients.

Transport success is allowed only after durable capture succeeds. AERA must not return success for an event held only in process memory.

### 3. `RETRY_LATER`

Use when AERA cannot resolve required server authority or cannot durably capture a delivery (for example database/payload-store outage).

This is an infrastructure failure, not a billing decision. The endpoint must not pretend the event was accepted. Provider-specific retry behavior can map this to an appropriate temporary failure response. Public tracking may lose a browser event in this case; it must still not claim durable acceptance when none occurred.

## Ordering

Commercial disposition never weakens transport security.

Provider webhook order:

1. resolve workspace/connection without leaking cross-tenant existence;
2. verify provider webhook signature/timestamp using the existing connector contract;
3. parse/minimize the provider event;
4. resolve server-owned onboarding/effective product access;
5. `PROCESS`, `QUARANTINE` or `RETRY_LATER`;
6. acknowledge only according to the selected disposition and durable outcome.

Tracking order:

1. validate site key, Origin and batch shape;
2. enforce existing per-site/per-client rate limits;
3. parse/minimize tracking events;
4. resolve server-owned onboarding/effective product access;
5. `PROCESS`, `QUARANTINE` or `RETRY_LATER`;
6. return accepted counts only for durably processed or durably quarantined events.

No billing/access detail is returned to an unauthenticated external sender.

## Recovery

When product writes become allowed again, a worker-owned replay path processes quarantined envelopes through the same connector normalization and canonical idempotency rules.

Recovery must be:

- workspace-scoped;
- dedupe-safe;
- bounded/concurrent-safe;
- resumable after worker failure;
- observable through counts/age/failures, without exposing raw payload content;
- fenced so a workspace that becomes blocked again stops canonical replay.

A payment success redirect is not a recovery authority. Replay begins only from server-owned effective product access.

## Retention and capacity

**Unresolved prerequisite for enforcement:** the repository currently defines neither a durable raw-payload store nor an approved quarantine retention/capacity policy.

Stage 3B3 must not invent a retention duration, silently keep payloads forever, or drop quarantined events on an arbitrary timer. Before runtime enforcement is enabled, a follow-up change must define:

- encrypted payload-store implementation and deletion semantics;
- per-workspace/global storage quotas and abuse limits;
- retention duration and expiry behavior;
- what the product communicates when quarantined history expires;
- metrics/alerts for oldest quarantined event, bytes, replay failures and capacity pressure.

## Consequences

- External senders are not used as a billing oracle.
- Valid business events are not deliberately discarded solely because product writes are temporarily blocked.
- Commercially blocked workspaces do not keep mutating canonical analytics data.
- External ingestion enforcement remains **deferred** until durable payload capture + retention/capacity policy exist.
- `raw_ingestion_envelopes` can remain the metadata/index layer, but its current `payloadReference` contract must be backed by real durable storage before `QUARANTINE` is used.
- Provider webhooks and public tracking are not changed by this ADR-only Stage 3B3a branch.

## Non-goals

- defining PAST_DUE/GRACE_PERIOD → READ_ONLY policy;
- changing provider signature verification or tracking validation/rate limits;
- changing authenticated integration guards from Stage 3B2;
- implementing raw-payload storage in this ADR commit;
- defining Telegram commercial behavior.
