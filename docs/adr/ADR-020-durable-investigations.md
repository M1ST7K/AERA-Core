# ADR-020: Durable Investigations use explicit collaboration RBAC and immutable evidence snapshots

Status: **Accepted**  
Date: 2026-10-13

## Context

Blueprint V2.2 introduces durable, workspace-owned Investigations that collect deterministic Signals and Evidence around a business question or anomaly. Blueprint V2 intentionally deferred the lifecycle, explicit permissions, ownership/participant semantics, timeline versioning, audit behaviour and evidence retention decision until V2.2.

AERA already has permission-based workspace RBAC, workspace-bound repositories, commercial product read/write authority and append-only audit entries. Investigations must extend those authorities rather than introduce a second tenant or role system.

V2.1 Evidence is provider-neutral and content-addressed, but is returned as a self-contained analytical snapshot rather than stored durably. V2.2 therefore also needs an explicit rule for preserving Investigation citations after source data changes.

## Decision

### Lifecycle

Investigation status is one of:

- `open` — active work;
- `resolved` — a conclusion has been recorded;
- `archived` — terminal/read-only.

Allowed transitions are:

- `open → resolved`;
- `resolved → open`;
- `open → archived`;
- `resolved → archived`.

`archived` is terminal in V2.2. There is no hard-delete endpoint and no unarchive transition.

Resolving requires a non-empty human conclusion. The conclusion is appended as an immutable timeline event atomically with the status change. Reopening never deletes historical conclusions.

### Explicit workspace permissions

Add:

- `investigations.read`;
- `investigations.contribute`;
- `investigations.manage`.

Role grants:

- `owner`: read + contribute + manage;
- `admin`: read + contribute + manage;
- `member`: read + contribute.

Permission checks use the existing workspace permission model. Investigation ownership does not bypass current membership, RBAC or commercial access.

Read ordering:

```text
authenticated session
→ active workspace membership
→ investigations.read
→ active workspace
→ effective product-read authority
→ Investigation read
```

Write ordering:

```text
authenticated session
→ active workspace membership
→ required Investigation permission
→ active workspace
→ effective product-write authority
→ idempotency/version checks
→ mutation
```

### Ownership and participants

Every Investigation has exactly one `ownerUserId`; the creator is the initial owner.

Owner transfer and participant management require `investigations.manage`. The target owner/participant must be an active member of the same workspace at mutation time. Participants are unique and the owner is stored separately rather than duplicated in the participant set.

Historical owner/participant ids may remain in immutable timeline records after membership changes, but current workspace membership is always required for access.

### Contributions and management

`investigations.contribute` permits, on an `open` Investigation only:

- append an immutable note;
- attach a current server-generated Signal snapshot.

`investigations.manage` permits, while the Investigation is not archived:

- title/summary changes;
- owner transfer;
- participant add/remove;
- resolve/reopen/archive transitions.

Resolved Investigations reject ordinary contributions until explicitly reopened. Archived Investigations reject all mutations.

### Append-only timeline

Timeline events are immutable and are never edited or deleted in V2.2.

Server/system event kinds:

- `created`;
- `metadata_changed`;
- `owner_changed`;
- `participant_added`;
- `participant_removed`;
- `status_changed`.

User/semantic event kinds:

- `note_added`;
- `signal_attached`;
- `conclusion_recorded`.

Corrections are represented by new events. A state-changing mutation, its timeline event(s) and its audit record(s) must commit atomically.

### Optimistic concurrency and idempotency

Each Investigation aggregate carries monotonic integer `version`, starting at 1. Every mutation supplies `baseVersion`.

- exact match: mutation may commit and increments version once;
- mismatch: fail with `409 INVESTIGATION_VERSION_CONFLICT` and current-version metadata;
- no last-write-wins fallback.

Mutations require `x-aera-idempotency-key`. Idempotency identity is `(workspace, actor, operation, key)` plus a deterministic request fingerprint. An exact retry returns the original result; reusing a key for different input fails closed.

### Durable Signal/Evidence snapshots

Investigation-linked analytical evidence is materialized as immutable **public-safe DTO snapshots**:

- the exact server-generated `SignalDto`;
- every `EvidenceItemDto` referenced by that Signal;
- their evidence ids, versions, periods and generated-at metadata;
- attachment actor/time metadata.

Investigation evidence never stores connector credentials, OAuth tokens, provider raw payloads, canonical records, customer free text/direct PII or hidden billing state.

Clients do not submit Evidence payloads as authority. A Signal attachment request identifies the `signalId` and analytical period context. After current tenant/RBAC/product-write checks, the server recomputes the current authorized Signal/Evidence bundle, finds the Signal and snapshots that server-generated Signal plus its Evidence atomically with the timeline/version/audit mutation.

If the Signal no longer resolves, the attachment fails closed. The returned attachment is the canonical snapshot attached at mutation time.

### Audit

Extend the audit action vocabulary with:

- `investigation_created`;
- `investigation_changed`;
- `investigation_timeline_appended`.

Audit details contain ids, operation metadata and changed field names. They do not contain note/conclusion text or Evidence payload bodies.

## Consequences

- Durable Investigation citations remain inspectable after analytical source data changes.
- A workspace member can collaborate without receiving owner/admin management authority.
- Ownership remains product metadata rather than an authorization shortcut.
- Archived cases preserve history because V2.2 has no destructive delete path.
- Mutation retries are safe and concurrent edits fail explicitly.
- Storage is larger because safe Evidence snapshots are immutable; this is accepted in exchange for citation integrity.
- A client that viewed an older Signal may attach a newer server-authoritative snapshot at mutation time; the mutation response is the canonical attached snapshot and clients must render that returned state.

## Storage requirements

The durable model separates Investigation aggregate/state, participants, append-only timeline, immutable Signal snapshots, immutable Evidence snapshots and mutation-idempotency records. Tenant isolation must be enforced at the store/database boundary using workspace scope/composite constraints, not only at HTTP validation.

Migration numbering is allocated from live canonical `main` only after this ADR is accepted, per the Blueprint V2.2 prerequisite.
