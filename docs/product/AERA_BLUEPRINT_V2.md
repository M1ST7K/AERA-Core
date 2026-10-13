# AERA Blueprint v2 — Signals → Evidence → Investigations → Ask AERA

Status: **target product architecture / specification**  
Date: **2026-10-13**  
Specification base: `c9092711dd32b1b67bcc84b51f150cf200833277`  

> This document describes the target architecture that follows the current commercial-authority
> work. It does **not** claim that the described v2 runtime, storage, APIs or AI features are
> merged, deployed or production-confirmed. Current production state remains established by the
> reconciliation ledger, deployed runtime SHA, migration evidence and health/schema smoke.

## 1. Why Blueprint v2 exists

AERA already answers deterministic business questions from normalized workspace data:

- canonical records and cross-source identity;
- authority/conflict resolution;
- deterministic attribution;
- metrics with trust, provenance, freshness and availability;
- Data Quality findings;
- evidence-backed rule-based Insights.

Blueprint v2 does **not** replace that engine with an LLM. It turns the existing analytical truth
into an inspectable product loop:

```text
Protected analytics
      ↓
    Signal
      ↓
   Evidence
      ↓
 Investigation
      ↓
   Ask AERA
      ↓
cited answer / recommended next view
```

The design goal is simple: every important conclusion must remain explainable from server-owned,
workspace-authorized evidence. AI may reason over facts; it never becomes the fact authority.

## 2. Source-of-truth hierarchy

Blueprint v2 must coexist with current architecture and ADR documents without creating a second
competing history.

| Concern | Authority |
| --- | --- |
| Deployed production/runtime state | deployed SHA + health/schema smoke + `AERA_RECONCILIATION_STATUS.md` |
| Current runtime architecture snapshot | `docs/architecture/CURRENT_ARCHITECTURE_2026-10-11.md` and later dated snapshots |
| Stable architectural decisions | accepted ADRs in `docs/adr/` |
| Commercial planning/prices/conflicts | `docs/product/PRICING.md` plus canonical server catalog when implemented |
| Commercial route classes | `docs/product/EFFECTIVE_ACCESS_ROUTE_MAP.md` |
| **Target v2 product architecture** | **this document** |

If this document conflicts with an accepted ADR about an already-implemented boundary, the ADR
wins until an explicit superseding ADR is accepted.

## 3. Existing primitives v2 must reuse

### 3.1 Metrics are evidence-quality facts

`MetricDto` already carries the properties needed for trustworthy evidence:

- current and comparison values;
- unit/currency/revenue semantics;
- trust class;
- availability and unavailable reason;
- coverage;
- provenance;
- data freshness;
- calculation timestamp and calculation version.

Blueprint v2 must not create a parallel metric model for AI. A metric that is `null`, unavailable
or degraded remains so in every higher layer.

### 3.2 Insights are proto-Signals

`@aera/insights` already produces deterministic `Insight` objects from metrics, Data Quality and
connection health. Each Insight has:

- stable type/id semantics;
- severity;
- trust;
- magnitude;
- explicit evidence rows;
- current/comparison periods;
- affected metric/channel/connection references;
- a recommended next view;
- a calculation/rule version internally.

Insight rules do not inspect provider raw payloads. This is the correct first Signal producer.
Blueprint v2 starts by adapting and strengthening this surface, not by rewriting it.

### 3.3 Data Quality remains its own authority

Data Quality already models severity, source scope, affected metrics, recommendation keys and
occurrence history. A DQ issue may support a Signal or an Ask AERA answer, but v2 must not hide or
reinterpret it as AI confidence.

### 3.4 Canonical records remain the data boundary

Provider payloads are normalized before analytics. Credentials, secrets, raw payloads and
customer free text/PII are not public analytical DTOs and must not enter the Ask AERA model path.

### 3.5 Audit remains append-only

Existing workspace audit principles extend to management of durable Investigations and future
approved actions. AI conversation text is not an audit substitute.

## 4. Target conceptual model

### 4.1 Signal

A **Signal** is a server-generated, deterministic or explicitly policy-defined observation that
merits attention.

A Signal is **not**:

- a provider webhook/event;
- an LLM-generated claim;
- a notification delivery record;
- a durable Investigation by itself.

Target Signal projection:

```ts
type Signal = {
  id: string
  type: string
  severity: 'critical' | 'warning' | 'info'
  trust: TrustClass
  magnitude: number | null
  period: Period
  comparisonPeriod: Period | null
  affected: Array<{ kind: 'connection' | 'channel' | 'metric'; id: string }>
  evidenceRefs: EvidenceRef[]
  nextView: string | null
  ruleVersion: number
  generatedAt: string
}
```

This shape is conceptual, not yet a public API contract. V2.1 should adapt existing Insights into
this model with minimal duplication.

#### Signal invariants

1. Signal generation is reproducible for the same versioned analytical inputs.
2. A Signal must have inspectable evidence or explicitly state that evidence is unavailable.
3. Severity never upgrades trust.
4. A Signal cannot turn unavailable/null data into zero.
5. An LLM cannot create a canonical Signal directly in v2.
6. Signal notification delivery re-checks current access at send time.

### 4.2 Evidence

**Evidence** is a citation-safe, provider-neutral fact bundle that supports a Signal,
Investigation or Ask AERA answer.

Evidence sources may include:

- metric snapshots;
- metric provenance/coverage/freshness;
- Data Quality facts;
- connection-health facts;
- authority/conflict summaries;
- deterministic attribution/coverage summaries;
- sanitized aggregate facts derived from canonical records.

Conceptual reference:

```ts
type EvidenceRef = {
  id: string
  kind: 'metric' | 'data_quality' | 'connection_health' | 'conflict' | 'aggregate'
  asOf: string
  version: number
}
```

A fetched evidence item must include enough metadata to explain its origin and temporal scope.
Exact storage/DTO fields belong to V2.1.

#### Evidence invariants

1. Evidence is workspace-scoped and authorization is checked before retrieval.
2. Evidence never contains connector credentials, OAuth tokens or payment-provider secrets.
3. Evidence never exposes provider raw payload bodies.
4. Evidence sent to AI excludes customer free text and direct PII unless a future explicit privacy
   design permits a narrowly scoped field.
5. `null` remains unknown; no renderer or AI adapter converts it to zero.
6. Trust/provenance/freshness/calculation version travel with the fact they qualify.
7. A citation must resolve to the exact evidence/version used for the answer, not merely to a
   mutable dashboard URL.
8. Evidence unavailable because of access, deletion or retention is reported as unavailable; it
   is never reconstructed by guessing.

### 4.3 Investigation

An **Investigation** is a durable, workspace-owned case that collects Signals and Evidence around
one business question or anomaly.

It is not an AI transcript and it is not a replacement for source-of-truth business systems.

Target responsibilities:

- human-readable title/summary;
- workspace ownership;
- explicit owner/participants when that model is accepted;
- linked Signals;
- immutable or versioned Evidence references/snapshots;
- append-only user/server timeline events;
- explicit conclusion/decision metadata when a person records it;
- audit entries for management changes.

Blueprint v2 deliberately does **not** freeze the Investigation status enum, role permissions or
ownership-transfer rules yet. Those semantics must be accepted before V2.2 creates durable DB
state.

#### Investigation invariants

1. Every Investigation belongs to exactly one workspace.
2. Cross-workspace Evidence references are rejected server-side.
3. Removing access to a workspace removes access to its Investigations immediately.
4. Timeline history is append-oriented; edits that materially change meaning require versioning or
   explicit replacement events.
5. An Ask AERA response may be attached to an Investigation, but the response is advisory content,
   not canonical evidence.

### 4.4 Ask AERA

**Ask AERA** is the server-owned reasoning layer over already-authorized Evidence and optional
Investigation context.

It is not a database, connector, payment authority or autonomous CRM agent.

#### Hard boundaries

1. The model path never calls CRM/provider APIs directly.
2. The model never receives connector credentials, OAuth secrets or raw provider payloads.
3. The model never receives payment-provider secrets or hidden Billing Center state.
4. Every factual business claim in a successful answer must cite Evidence references.
5. When evidence is insufficient, conflicting, stale or unavailable, the answer says so instead of
   fabricating certainty.
6. Model output never changes provider/CRM data in Blueprint v2.
7. Model output never grants trial, paid access, permissions or entitlements.
8. Prompt text is not trusted authorization context; current server session/workspace/RBAC is.
9. AI usage/metering is a separate commercial authority from permission to read business data.
10. Any future write action requires a separate action/approval architecture with capability,
    consent, audit, idempotency and rollback semantics.

## 5. Authority and access ordering

### 5.1 Signals and Evidence reads

Target ordering for workspace-scoped Signal/Evidence reads:

```text
authenticated session
→ active membership in requested workspace
→ explicit analytics.read permission
→ active workspace
→ effective commercial product-read authority
→ evidence/signal read
```

This follows the existing route-map principle: tenant/RBAC failures happen before commercial
state is read.

### 5.2 Investigations

Do not infer Investigation rights from role rank. V2.2 must introduce explicit permissions when
its lifecycle is accepted, for example conceptually:

- `investigations.read`
- `investigations.manage`

Names are proposals only until the implementation slice defines them.

### 5.3 Ask AERA

Ask AERA must fail closed until AI commercial policy is explicit.

Candidate ordering for V2.3:

```text
authenticated session
→ active membership
→ explicit analytics/AI permission
→ active workspace
→ product-read authority
→ AI entitlement / usage budget
→ authorized evidence retrieval
→ model invocation
```

The current effective-access vocabulary includes future `READ_ONLY`, but delinquency semantics are
not resolved. Blueprint v2 must not silently decide that READ_ONLY permits paid inference. Until an
explicit policy exists, the implementation should require the stricter accepted access mode.

## 6. Runtime/data flow

```mermaid
flowchart LR
  subgraph Sources[Business and marketing sources]
    CRM[CRM / sales / booking / commerce]
    WEB[Tracking / marketing facts]
  end

  subgraph Existing[AERA canonical analytics]
    ING[Ingestion + mapping]
    CAN[Canonical records]
    SEM[Identity + authority + attribution]
    MET[Metrics\ntrust + provenance + freshness]
    DQ[Data Quality]
    INS[Insight rules]
  end

  subgraph V2[Blueprint v2]
    SIG[Signals]
    EVD[Evidence projection]
    INV[Investigations\ndurable in V2.2]
    ASK[Ask AERA\nserver reasoning in V2.3]
  end

  subgraph Clients[Authorized clients]
    DESK[Desktop]
    TG[Telegram / future surfaces]
  end

  CRM --> ING
  WEB --> ING
  ING --> CAN
  CAN --> SEM
  SEM --> MET
  MET --> DQ
  MET --> INS
  DQ --> INS

  INS --> SIG
  MET --> EVD
  DQ --> EVD
  SIG --> EVD
  SIG --> INV
  EVD --> INV
  EVD --> ASK
  INV --> ASK

  SIG --> DESK
  EVD --> DESK
  INV --> DESK
  ASK --> DESK

  SIG -. authorized notification hooks later .-> TG
```

The v2 layer consumes existing analytical authority. It does not bypass normalization, source
authority, attribution or Data Quality.

## 7. Citation and versioning model

Ask AERA is useful only if a user can inspect why an answer exists.

A citation should be stable enough to answer:

- which workspace fact was used;
- what period/as-of time it represented;
- what calculation/rule version produced it;
- what trust/provenance/coverage qualified it;
- whether it was stale/degraded/unavailable;
- whether the cited version still exists.

### Target citation behavior

- Answers return structured citation ids alongside prose/structured claims.
- Citation ids resolve server-side only after the caller passes current tenant/RBAC/commercial
  checks.
- A citation cannot be used as a bearer token to bypass workspace authorization.
- Investigation-linked evidence should refer to immutable/versioned evidence, not "whatever this
  metric says today".
- Recalculation may create a newer Evidence version; it must not rewrite the historical evidence a
  prior Investigation conclusion cited.

V2.1 must decide whether evidence versions are materialized records or deterministic snapshots
addressable by a stable digest/reference. That storage decision is deliberately deferred from this
spec.

## 8. API/contract direction

No endpoint below exists merely because it appears here. V2.1/V2.2/V2.3 own concrete contracts.

Candidate surfaces:

```text
GET  /v1/workspaces/:workspaceId/signals
GET  /v1/workspaces/:workspaceId/signals/:signalId
GET  /v1/workspaces/:workspaceId/evidence/:evidenceId

GET  /v1/workspaces/:workspaceId/investigations
POST /v1/workspaces/:workspaceId/investigations
GET  /v1/workspaces/:workspaceId/investigations/:investigationId
POST /v1/workspaces/:workspaceId/investigations/:investigationId/timeline

POST /v1/workspaces/:workspaceId/ask
```

Contract rules:

- public DTOs contain no provider payloads, credentials or canonical internals;
- clients never construct Evidence authority from local dashboard values;
- Ask responses include structured citations and an explicit evidence sufficiency state;
- mutation idempotency/version-conflict behavior is defined before Investigation writes ship;
- API errors remain request-id-bearing and provider-neutral.

## 9. Ask AERA answer contract direction

A successful answer should be structured enough to distinguish narrative from evidence.

Conceptual shape:

```ts
type AskAeraAnswer = {
  answer: string
  citations: Array<{
    evidenceId: string
    claimIds: string[]
  }>
  sufficiency: 'sufficient' | 'partial' | 'insufficient'
  warnings: string[]
  recommendedViews: string[]
  generatedAt: string
}
```

This is not yet a public DTO. The key invariant is that `answer` is not the only output: evidence
links and insufficiency state are first-class.

## 10. AI/privacy/security boundary

Before V2.3 can ship, its provider/model adapter must define:

- exact fields allowed into model context;
- redaction/sanitization rules;
- retention policy for prompts/responses/provider logs;
- model/provider configuration and server-side secrets;
- timeout/retry/circuit-breaker behavior;
- usage accounting;
- evidence citation validation after generation;
- observability ids linking request → evidence retrieval → model call without logging sensitive
  payloads.

Model prompts must not contain credentials, raw provider payloads or hidden user data simply
because the server can access them.

## 11. Notifications and automation

Signals may later drive alerts, digests or automation suggestions, but Blueprint v2 does not create
a second notification subsystem.

Rules:

- use existing notification authority/adapters;
- re-check active membership/RBAC/product access at delivery time for protected content;
- notification payloads reference a Signal/Investigation rather than copying unrestricted
  evidence;
- Telegram-specific preferences remain Telegram-owned until a broader first-party notification
  model is explicitly designed;
- "Ask AERA" cannot silently schedule or execute provider writes.

## 12. Implementation stages

### V2.0 — specification

Scope: this document and architecture pointers only.

Acceptance:

- target/current/deployed states are clearly separated;
- existing analytical primitives are mapped to v2;
- privacy/authority/citation invariants are explicit;
- no runtime, API, DB or UI change is required.

### V2.1 — Signal + Evidence contracts

Scope:

- introduce typed provider-neutral Signal/Evidence contracts;
- adapt existing Insights into Signal projections;
- expose rule/calculation version needed for reproducibility;
- define stable evidence references and citation resolver;
- focused regressions for null/trust/provenance/workspace scoping;
- **no LLM**.

Prefer adapting existing `Insight`/`InsightDto` rather than building a second rules engine.

### V2.2 — durable Investigations

Prerequisites:

- accepted lifecycle;
- explicit RBAC permissions;
- ownership/participant semantics;
- timeline versioning rules;
- audit behavior;
- evidence retention/versioning decision.

Only then:

- allocate the next migration number from live canonical `main` at implementation time;
- create workspace-scoped storage;
- enforce tenant constraints/fail-closed writes;
- add append-oriented timeline/audit;
- add typed API/client projections.

### V2.3 — Ask AERA read path

Prerequisites:

- accepted AI entitlement/metering policy;
- privacy/provider retention decision;
- server-side model adapter and secret handling;
- citation contract/resolver;
- evidence insufficiency behavior;
- current commercial-access policy for AI inference.

Then:

- retrieve authorized evidence server-side;
- invoke the model only with minimized evidence context;
- validate/return citations;
- never mutate provider systems;
- meter usage from server-owned execution, not client counters.

### V2.4 — delivery/automation hooks

- Signal-driven alerts/digests via existing notification authority;
- live authority re-checks at delivery;
- Investigation reminders/assignment only after Investigation permissions exist;
- no autonomous provider writes.

### Later — approved actions

CRM/provider mutations, writeback, agents and autonomous actions are outside Blueprint v2 core.
They require a separate architecture covering explicit consent, provider capability, dry-run/preview,
idempotency, audit, conflict handling and rollback/recovery.

## 13. Explicit non-goals

Blueprint v2 does not:

- replace provider systems;
- introduce a second canonical data model;
- let an LLM decide paid/trial/RBAC state;
- make AI prose evidence;
- grant READ_ONLY commercial semantics that have not been accepted;
- resolve Team membership mutation policy;
- resolve external-ingestion suspension before ADR-019 prerequisites exist;
- enable provider writeback;
- silently expand business-source capacity;
- declare unmerged stacked work production-ready.

## 14. Open product dependencies that remain explicit

### Business-source capacity

`PRICING.md` preserves a historical paid expansion model up to 10 CRM connections while the current
technical MVP limit is 3 Business Sources. Blueprint v2 does not choose between them.

### AI Actions / metering

Pricing planning contains AI Action quotas/top-ups, but no canonical usage authority/metering path
is accepted in the current runtime. Ask AERA cannot ship paid usage based on a client-side counter.

### READ_ONLY

`READ_ONLY` exists in the effective-access vocabulary, but delinquency/grace behavior is not fully
resolved. Signal/Evidence/Ask access must use the route policy accepted at implementation time.

### External ingestion suspension

ADR-019 requires durable encrypted capture, retention/capacity and replay semantics before runtime
quarantine enforcement. Blueprint v2 does not bypass those prerequisites.

### Team mutations

Invite/acceptance, role changes, suspend/remove, last-owner, maxUsers and ownership transfer remain
separate policy work. Investigation permissions must not piggyback on unfinished Team mutations.

### Desktop billing controls

The broader Desktop Billing Center control/recovery implementation is preserved in deferred draft
PR #69. It is not part of the read-only Desktop projection checkpoint and not a Blueprint v2
prerequisite.

## 15. ADR map

Blueprint v2 builds on the existing ADR corpus rather than copying it.

- ADR-001 — Tauri desktop boundary
- ADR-002 — cloud integration runtime
- ADR-003 — canonical domain model
- ADR-004 — 1–3 Business Sources technical model
- ADR-005 — connector SDK
- ADR-006 — capability-driven provider behavior
- ADR-007 — source authority/conflict policy
- ADR-008 — verified revenue semantics
- ADR-009 — deterministic attribution
- ADR-010 — PostgreSQL tenancy
- ADR-011 — read-only MVP integrations
- ADR-012 — updater signing
- ADR-013 — Universal REST connector
- ADR-014 — rotating desktop sessions
- ADR-015 — amoCRM connector
- ADR-016 — integration presets
- ADR-017 — OAuth connect
- ADR-018 — ad spend / OAuth providers
- ADR-019 — external-ingestion suspension prerequisites

A future decision that changes one of these implemented boundaries requires a new/superseding ADR,
not a silent Blueprint edit.

## 16. Release/gate rules for v2

Every implementation slice keeps the existing release discipline:

- branch from the actual canonical line for that slice;
- inspect current migration journal before allocating schema numbers;
- tenant/RBAC failures precede protected data/commercial reads;
- frontends render server-owned authority and never reconstruct it;
- focused tests plus repo type/lint/format/build gates;
- schema work gets fresh migration-chain verification and parity checks;
- zero-step GitHub Actions runs are infrastructure failure, not green evidence and not code failure;
- production state is established only by exact deployed SHA + required health/schema smoke.

## 17. Definition of Blueprint v2 success

Blueprint v2 is successful when a user can move from a business anomaly to a cited explanation
without sacrificing AERA's existing truth model:

1. A deterministic Signal says **what changed**.
2. Evidence shows **which facts support it** and how trustworthy/fresh they are.
3. An Investigation preserves **what the team is examining and deciding**.
4. Ask AERA explains **what the evidence means**, with citations and explicit limits.
5. No layer bypasses tenant isolation, source authority, Data Quality, commercial access or privacy.
6. AI remains a reasoning interface over AERA's evidence — never the system of record.
