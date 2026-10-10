# AERA PRODUCT LOGIC BLUEPRINT v2 — Signals-first

Status: **PROPOSED successor to Blueprint v1**  
Base architecture: canonical Phase 10 stack (`feat/product-logic-phase-10-admin`)  
Product loop: **Observe → Detect → Investigate → Prove → Act**

This document defines the proposed next product direction for AERA **on top of**, not instead of, the
canonical authority boundaries already implemented through Blueprint v1 Phases 1–10.

Until this document is explicitly adopted/merged, `AERA_PRODUCT_LOGIC_BLUEPRINT_V1.md`,
`AERA_ARCHITECTURE_MAP.md` and `AERA_IMPLEMENTATION_STATUS.md` remain the source of truth for shipped and
implemented-in-stack behavior.

If v2 requires changing an already implemented authority boundary (Trial, Billing, Entitlements,
Membership/AuthZ, Onboarding, Payment truth, IntegrationSlot semantics), that change requires an explicit ADR
and migration plan. Implementation PRs must not silently reinterpret v1 behavior.

---

## 0. Product thesis

AERA should not primarily wait for a user to open a dashboard and ask the right question.

The primary product behavior becomes:

```text
OBSERVE
  ↓
DETECT
  ↓
INVESTIGATE
  ↓
PROVE
  ↓
ACT
```

- **Observe** — keep business data fresh, normalized and trustworthy.
- **Detect** — deterministically identify material business/data changes that deserve attention.
- **Investigate** — decompose a change into the strongest factors supported by available data.
- **Prove** — show the facts, calculation context, freshness, trust, coverage and limitations.
- **Act** — let a human continue analysis, repair data, acknowledge/snooze, share/report, or follow a safe
  next step.

Primary public promise:

> **AERA замечает, когда в бизнесе что-то меняется. И помогает понять почему.**

Trust promise:

> **Каждый вывод можно проверить.**

The first promise drives purchase intent. The second makes repeated use possible.

---

## 1. Primary ICP

First go-to-market optimization target:

- owner, commercial director or sales leader;
- small/mid-size company with meaningful recurring sales activity;
- already uses a CRM/business system;
- already reviews numbers/reports;
- does not have a mature dedicated BI/data team.

Secondary product users:

- Finance — metric consistency, reconciliation and evidence.
- Analyst — reproducibility, limitations and controlled drill-down.
- Operations — integration health and data-quality remediation.

AERA may support all roles, but onboarding, Overview and website messaging should optimize first for the
primary champion rather than present every role as equally primary.

---

## 2. Canonical authority boundaries preserved from v1

Blueprint v2 **must preserve** these existing authorities unless an ADR explicitly changes one.

| Concern | Canonical authority | v2 rule |
| --- | --- | --- |
| User identity | `@aera/auth` + User persistence | Signal/AI code never becomes identity authority |
| Platform authority | Identity `platformRole = USER / ADMIN / SUPPORT` | Workspace roles never grant platform admin |
| Tenant access | active `WorkspaceMembership` + centralized permission matrix | no direct role checks in new endpoints |
| Workspace lifecycle | Workspace | Signal state never substitutes workspace status |
| Onboarding | `OnboardingProgress` backend reducer | extend/project it; do not create a second onboarding machine |
| Trial | `TrialGrant` | v2 does not silently move trial start |
| Commercial state | PlanPrice / Subscription / SubscriptionItem / IntegrationSlot | no plan-name feature checks |
| Paid truth | verified provider webhook + Payment persistence | Signal/AI/UI never activates paid state |
| Product access | Effective Entitlements | every new paid capability uses entitlements |
| CRM capacity | effective `crm.integrations.max` + IntegrationSlots | connection row count is not commercial authority |
| Integration lifecycle | integration/runtime repository | notification/billing does not own connection state |
| Analytics facts | canonical ingestion/analytics/semantic layer | Desktop/LLM do not calculate authoritative facts |
| Secrets | encrypted credential store/server config | no secrets in Evidence/notifications/client DTOs |
| Audit | append-only audit | console logs are not audit |

Existing invariants remain non-negotiable:

1. unknown ≠ zero;
2. expected revenue ≠ confirmed/paid revenue;
3. attribution remains deterministic;
4. trust/freshness/provenance travel with analytical facts;
5. data-quality degradation propagates to affected conclusions;
6. provider-specific behavior remains behind connector/runtime boundaries;
7. workspace-owned data remains tenant-scoped;
8. critical business effects are idempotent at the database boundary;
9. frontend route guards are UX, not authorization;
10. AI does not bypass the semantic/permission/entitlement layers.

---

## 3. Current analytics → target product architecture

Current conceptual path:

```text
Connector
  -> Raw ingestion
  -> canonical records
  -> identity / attribution / authority resolution
  -> metrics
  -> data quality
  -> request-time insights
  -> Dashboard / Insights page
```

Target path:

```text
Connector
  -> Raw ingestion
  -> canonical records
  -> identity / attribution / authority resolution
  -> metrics + data quality
  -> deterministic Detection
  -> persistent Signal
  -> structured Investigation
  -> immutable Evidence
  -> Overview / Signals / Ask continuation / Notifications
```

The existing `packages/insights` rule set is the seed of the Detection layer. Do not replace proven rules with
an LLM classifier.

---

## 4. Canonical v2 product objects

### 4.1 Signal

A **Signal** is a persistent, evidence-backed condition that deserves attention.

Examples already represented by existing insight rules:

Business:
- `REVENUE_DROP`
- `LEAD_TO_OUTCOME_DROP`
- `OUTCOME_COMPLETION_DROP`
- `AVERAGE_VALUE_DROP`
- `CANCELLATION_SPIKE`
- `SOURCE_QUALITY_GAP`

Data/trust:
- `ATTRIBUTION_COVERAGE_LOW`
- `CONNECTION_STALE`
- `SCHEMA_MAPPING_BROKEN`
- `UNMATCHED_PAYMENT_SPIKE`
- `CROSS_SOURCE_CONFLICT_SPIKE`

A Signal is not a generated paragraph and is not recreated from scratch on every page request.

### 4.2 Investigation

An **Investigation** is a structured analysis attached to a Signal (or explicitly initiated by a user) that
tries to answer:

1. what changed;
2. where it changed;
3. which supported factors contributed most;
4. what evidence supports the findings;
5. what AERA cannot conclude;
6. what safe next step is available.

### 4.3 Finding

A **Finding** is a typed statement inside an Investigation.

Allowed MVP classes:

```text
OBSERVATION
CONTRIBUTION
CORRELATION
HYPOTHESIS
```

`CAUSAL` is reserved for a future capability and **must not be emitted in the MVP**.

Examples:

- `OBSERVATION`: verified revenue is 12.4% lower than the comparison period.
- `CONTRIBUTION`: new customers are the strongest negative customer-segment contribution.
- `CORRELATION`: average order value declined during the same period.
- `HYPOTHESIS`: acquisition performance may be involved, but ad-platform evidence is not connected.

### 4.4 Evidence

Evidence is inspectable business/calculation context, **not hidden model reasoning**.

Evidence may include:

- metric key and human definition;
- metric/calculation version;
- current and comparison period;
- filters and dimensions;
- current/comparison values;
- source facts and authority class;
- source freshness;
- attribution/identity coverage where applicable;
- data-quality issues;
- rule version;
- explicit limitations.

### 4.5 Action

An Action is a user-visible next step. In the MVP AERA remains read-only toward customer business systems
unless a separately designed write capability is explicitly approved.

Examples:

- open revenue/funnel/customer analysis;
- inspect a segment;
- fix mapping;
- reconnect a source;
- continue in Ask AERA;
- acknowledge/snooze a Signal;
- export/share a report when reports are available.

---

## 5. Signal lifecycle

Workspace truth:

```text
OPEN -> RESOLVED
OPEN -> SUPERSEDED
```

User-specific interaction state is separate:

```text
unseen
seen
acknowledged
snoozed
hidden/dismissed-for-me
```

A member dismissing a Signal for themselves must not mutate workspace analytical truth for other members.

### 5.1 Fingerprint and exactly-once business identity

Every rule defines a deterministic fingerprint from stable dimensions, for example:

```text
workspace + signal_type + metric_key + relevant_dimension + rule_version
```

A repeated evaluation for the same active condition updates the existing Signal rather than creating alert
spam.

### 5.2 Anti-flapping

Every threshold rule that can oscillate must define:

- trigger threshold;
- resolve threshold;
- minimum sample/coverage;
- minimum persistence where necessary;
- cooldown/re-notification policy.

Example:

```text
trigger: verified revenue delta <= -10%
resolve: verified revenue delta > -6%
```

Trigger and resolve thresholds intentionally differ.

---

## 6. Persistence additions

Migration numbering is global. The implementation branch must allocate the next migration **at implementation
time from the then-canonical head**. This document does not reserve migration number `0020` or any other
number.

All tenant-owned rows carry `workspace_id` and are covered by tenant-isolation tests.

### 6.1 `signals`

```text
id
workspace_id
fingerprint
signal_type
metric_key nullable
severity                 INFO | WARNING | CRITICAL
trust_class
status                   OPEN | RESOLVED | SUPERSEDED
magnitude nullable
period_from
period_to
comparison_from nullable
comparison_to nullable
first_detected_at
last_detected_at
resolved_at nullable
rule_version
analysis_watermark
latest_evidence_id nullable
created_at
updated_at
```

Required constraints/indexes:

- one OPEN Signal per `(workspace_id, fingerprint)`;
- workspace/status/severity/last_detected index;
- workspace/type/metric index.

### 6.2 `signal_user_states`

```text
workspace_id
signal_id
user_id
first_seen_at nullable
last_viewed_at nullable
acknowledged_at nullable
snoozed_until nullable
dismissed_at nullable
```

Primary logical identity: `(signal_id, user_id)`.

### 6.3 `signal_feedback`

```text
id
workspace_id
signal_id
user_id
rating                   USEFUL | NOT_USEFUL | FALSE_POSITIVE
reason_code nullable
comment nullable
created_at
```

Feedback is a product-quality input. Free-text feedback must never directly rewrite detection rules.

### 6.4 `investigations`

```text
id
workspace_id
signal_id nullable
status                   QUEUED | RUNNING | COMPLETED | INSUFFICIENT_DATA | FAILED | STALE
metric_key nullable
period_from
period_to
comparison_from nullable
comparison_to nullable
analysis_watermark
analysis_version
summary_key nullable
summary_params jsonb nullable
limitations jsonb
created_at
completed_at nullable
```

A Signal may gain multiple Investigation versions as data changes. An older version can be marked STALE but
remains auditable.

### 6.5 `investigation_findings`

```text
id
workspace_id
investigation_id
rank
finding_type
metric_key nullable
dimension_key nullable
dimension_value nullable
current_value nullable
comparison_value nullable
delta nullable
contribution nullable
trust_class
statement_key
statement_params jsonb
limitations jsonb
evidence_snapshot_id
created_at
```

Structured facts are persisted separately from presentation copy.

### 6.6 `evidence_snapshots`

Evidence snapshots are immutable once published.

```text
id
workspace_id
subject_type             SIGNAL | FINDING | ASK_ANSWER
subject_id
metric_key nullable
metric_definition jsonb
period jsonb
comparison_period jsonb nullable
filters jsonb
dimensions jsonb
values jsonb
source_facts jsonb
freshness jsonb
coverage jsonb
trust_class
data_quality_issues jsonb
calculation_version
limitations jsonb
created_at
```

Do not copy raw connector payloads, secrets, password/session/token material or unnecessary PII into Evidence.

---

## 7. Detection engine

Detection remains deterministic and testable.

Target rule contract:

```ts
type DetectionRule = {
  key: SignalType
  version: number
  requiredMetrics: MetricKey[]
  minimumCoverage?: number
  evaluate(context: DetectionContext): DetectionResult | null
  shouldResolve(context: DetectionContext, openSignal: Signal): boolean
}
```

A DetectionResult carries:

```text
fingerprint
severity
metric
magnitude
period/comparison
affected dimensions
evidence inputs
investigation recipe key
```

### 7.1 Attention priority

A deterministic internal priority score may be used:

```text
priority =
  metric_weight
  × normalized_magnitude
  × trust_weight
  × coverage_weight
  × persistence_weight
```

Rules:

- no LLM decides business importance;
- DEGRADED evidence can lower/suppress a business Signal notification;
- a critical data-quality problem should produce a data/trust Signal rather than allow a confident business
  explanation through bad inputs;
- user/watchlist preferences may adjust explicit weights but not rewrite truth.

---

## 8. Investigation engine

Investigations are **recipe-driven**, not free-form autonomous agents.

### 8.1 Revenue-change recipe

When capabilities/data permit, evaluate:

- outcome/order volume;
- average verified value;
- new vs repeat customer mix;
- channel/source mix;
- product/category mix;
- region/location mix;
- attribution coverage;
- conflicting source facts;
- freshness/data-quality gates.

### 8.2 Funnel/conversion recipe

Evaluate:

- stage-by-stage volume and rate deltas;
- lead/source/channel splits;
- customer segments;
- mapping/status quality;
- sample size/coverage.

### 8.3 Cancellation recipe

Evaluate:

- cancellation count and rate;
- affected product/location/source segments;
- status-mapping changes;
- data-quality changes.

### 8.4 Data-quality recipe

Evaluate:

- affected connection;
- affected metrics;
- stale duration;
- missing/unmapped fields/statuses;
- first detected time;
- remediation route/action.

### 8.5 Insufficient data

If the evidence gate fails, Investigation terminates as `INSUFFICIENT_DATA` and returns:

- what AERA knows;
- what it cannot conclude;
- what source/history/field would be needed.

AERA must not substitute a speculative conclusion merely to fill the UI.

### 8.6 Causality language

MVP copy must not turn contribution/correlation into causality.

Prefer:

- `основной доступный фактор`;
- `наибольший вклад`;
- `изменилось одновременно`;
- `возможное объяснение`;
- `данных недостаточно, чтобы утверждать причину`.

---

## 9. Ask AERA

Ask AERA becomes a **second entry point into the same analytical truth**, not a parallel data/AI system.

Required flow:

```text
Question
  -> intent resolution
  -> metric/dimension resolution
  -> permission + entitlement checks
  -> controlled query plan
  -> semantic layer
  -> optional Signal/Investigation context
  -> Evidence-backed result
  -> natural-language presentation
```

Forbidden:

- unrestricted LLM-generated SQL against production tables;
- direct LLM access to connector credentials/raw provider payloads;
- inventing unknown metrics;
- returning a confident answer without limitations/evidence metadata;
- broadening authorization based on prompt text.

If Ask starts inside an Investigation, it inherits that Investigation context and continues it.

---

## 10. Async architecture: preserve sync authority, add analytical work separately

The current durable connection-scoped `SyncJob` / worker semantics remain unchanged.

Do **not** overload `sync_jobs` with arbitrary analytical/notification work.

Blueprint v1 implementation status already identifies a dedicated event/outbox system as not started. V2 may
introduce it, but as a new explicit module/ADR.

### 10.1 Proposed generic durable background work

```text
background_jobs
id
workspace_id nullable
job_type
idempotency_key UNIQUE
state                    QUEUED | RUNNING | SUCCEEDED | FAILED | DEAD_LETTERED | CANCELED
payload jsonb
attempt_count
max_attempts
available_at
lease_owner nullable
lease_expires_at nullable
last_error_code nullable
created_at
updated_at
completed_at nullable
```

Execution is at-least-once. Domain effects remain exactly-once by durable idempotency/unique constraints.

### 10.2 Proposed transactional outbox

```text
domain_outbox
id
workspace_id nullable
event_type
aggregate_type
aggregate_id
schema_version
payload jsonb
created_at
published_at nullable
attempt_count
```

The outbox prevents the state `DB commit succeeded but downstream analysis/notification scheduling was lost`.

### 10.3 Analytical job types

```text
analysis.detect_signals
analysis.build_investigation
analysis.refresh_signal
notifications.deliver
outbox.publish
```

Do not create a second sync queue for connector work.

### 10.4 Idempotency examples

```text
detect:<workspace>:<analysis_watermark>:<rule_set_version>
investigation:<signal>:<analysis_watermark>:<recipe_version>
notification:<signal>:<signal_revision>:<user>:<channel>
```

---

## 11. Domain events

Target events for v2 analytical behavior:

```text
ANALYSIS_WATERMARK_ADVANCED
SIGNAL_CREATED
SIGNAL_UPDATED
SIGNAL_ESCALATED
SIGNAL_RESOLVED
INVESTIGATION_REQUESTED
INVESTIGATION_COMPLETED
INVESTIGATION_INSUFFICIENT_DATA
INVESTIGATION_FAILED
SIGNAL_ACKNOWLEDGED
SIGNAL_SNOOZED
SIGNAL_DISMISSED_FOR_USER
NOTIFICATION_REQUESTED
NOTIFICATION_SENT
NOTIFICATION_FAILED
```

Existing lifecycle events/concepts from v1 remain authoritative (registration, onboarding/trial/billing/etc.).
V2 does not rename historical Trial/Payment/Entitlement state transitions merely to fit a new vocabulary.

Every durable event must have enough correlation metadata for:

```text
event_id
workspace_id where applicable
aggregate_id
occurred_at
schema_version
request_id / sync_job_id / background_job_id where applicable
```

---

## 12. Onboarding and activation: evolve, do not fork

`OnboardingProgress` remains the authority.

Current canonical states remain:

```text
WORKSPACE_CREATED
CRM_SELECTED
CRM_CONNECTED
MAPPING_REQUIRED
MAPPING_COMPLETED
SYNCING
READY
```

V2 must not add a second `onboarding_states` table or let Desktop infer completion.

### 12.1 New product-readiness projection

Add a backend-derived readiness projection/milestone **after/alongside READY**:

```text
TrustedAnalysisReadiness
NOT_READY
BASELINE_COLLECTING
READY
DEGRADED
```

It may be persisted as fields/events if necessary, but `OnboardingProgress` remains the master flow authority.

`TrustedAnalysisReadiness.READY` requires:

1. at least one active business integration;
2. durable initial sync evidence;
3. required mapping complete;
4. at least one primary KPI available;
5. KPI not blocked by critical DQ;
6. source/freshness/calculation provenance available;
7. if comparison history is absent, UI explicitly reports baseline collection rather than inventing a trend.

Canonical product analytics event:

```text
FIRST_TRUSTED_ANALYSIS_READY
```

Primary activation KPI:

```text
Time to First Trusted Analysis
```

Target hypothesis to validate for a native CRM connector: **< 15 minutes** on a typical supported account.

Secondary KPI:

```text
Time to First Trusted Signal
```

A healthy business may have no anomaly; therefore a Signal must **not** be required to complete onboarding.

### 12.2 Trial trigger is unchanged in this Blueprint

Current TrialGrant authority starts trial after the first successful real business/CRM initial sync / first
validated integration data receipt.

Blueprint v2 does **not** silently move `TRIAL_STARTED` to `FIRST_TRUSTED_ANALYSIS_READY`.

Why:

- Trial is already a durable implemented lifecycle/anti-abuse authority;
- Billing mirrors/depends on that lifecycle;
- changing the trigger is a commercial behavior migration, not a UI refactor.

If product testing later proves that trial should start only at trusted-analysis readiness, create a dedicated
ADR covering migration, existing TrialGrants, billing mirrors, anti-abuse and website copy.

---

## 13. Authorization and entitlements

New endpoints use the existing centralized permission matrix. Do not implement direct checks such as
`role === 'owner'`.

Proposed permission keys (final names require the same authorization-module conventions as current keys):

```text
signals.read
signals.interact
investigations.read
investigations.run
ask.use
notifications.read
notifications.manageOwn
notifications.manageWorkspaceDefaults
```

General policy:

- OWNER/ADMIN/MEMBER semantics continue through centralized permissions;
- platform USER/ADMIN/SUPPORT is a separate authority plane;
- SUPPORT remains read-only unless a specific audited platform-admin action is explicitly allowed;
- personal Signal seen/acknowledge/snooze state may be available to any member who can read that Signal;
- destructive/workspace-wide configuration stays behind appropriate management permissions;
- plan names never authorize features.

### 13.1 Entitlement examples

Do not hardcode these values before the commercial matrix is approved, but reserve the product boundary:

```text
signals.enabled
investigations.enabled
investigations.advanced
ask.enabled
notifications.email
notifications.telegram
reports.enabled
history.days
crm.integrations.max
```

Effective Entitlements remain the only product-access authority.

---

## 14. API v1 target surface

Add resources without breaking current `/v1` clients.

The canonical architecture map already recommends splitting `apps/api/src/app.ts` by domain after the stacked
gate. New v2 routes should follow that direction instead of making `app.ts` larger.

Suggested modules:

```text
apps/api/src/routes/signals.ts
apps/api/src/routes/investigations.ts
apps/api/src/routes/ask.ts
apps/api/src/routes/notifications.ts
```

### 14.1 Overview

```http
GET /v1/workspaces/:workspaceId/overview
```

Returns:

- attention summary (new/open warning/critical counts);
- top open Signals;
- compact trusted KPIs;
- data-health summary;
- generated-at/freshness metadata.

Existing analytics/dashboard endpoints remain available during migration.

### 14.2 Signals

```http
GET  /v1/workspaces/:workspaceId/signals
GET  /v1/workspaces/:workspaceId/signals/:signalId
POST /v1/workspaces/:workspaceId/signals/:signalId/acknowledge
POST /v1/workspaces/:workspaceId/signals/:signalId/snooze
POST /v1/workspaces/:workspaceId/signals/:signalId/dismiss-for-me
POST /v1/workspaces/:workspaceId/signals/:signalId/feedback
```

Filters:

```text
status
severity
type
from/to
includeResolved
```

### 14.3 Investigations

```http
GET  /v1/workspaces/:workspaceId/investigations
GET  /v1/workspaces/:workspaceId/investigations/:investigationId
POST /v1/workspaces/:workspaceId/signals/:signalId/investigations
```

Server decides whether a rebuild/new version is needed. A client does not overwrite findings.

### 14.4 Evidence

```http
GET /v1/workspaces/:workspaceId/evidence/:evidenceId
```

Returns sanitized structured facts only.

### 14.5 Ask AERA

```http
POST /v1/workspaces/:workspaceId/ask
```

Input:

```json
{
  "question": "Что произошло с повторными клиентами?",
  "context": {
    "signalId": "optional",
    "investigationId": "optional"
  }
}
```

Response must include:

```text
answer presentation
interpreted metric/dimensions/filters
finding type(s)
limitations
evidence references
```

### 14.6 Trusted-analysis readiness

Expose readiness through the existing bootstrap/onboarding projection rather than inventing a competing
frontend-owned route contract. A dedicated read endpoint is acceptable if needed, but the same backend source
must feed Bootstrap.

---

## 15. Desktop/Web App information architecture

Target customer navigation:

```text
Обзор
Сигналы
Аналитика
Исследования
Ask AERA
Отчёты
────────────
Данные
Интеграции
Настройки
```

This is target IA, not permission to ship empty routes.

### 15.1 Overview

Primary question:

> **Что требует внимания сейчас?**

Order:

1. changes since last visit;
2. open critical/warning Signals;
3. data-health interruption when evidence is degraded;
4. trusted KPI summary;
5. recent resolved Signals;
6. Ask AERA continuation entry.

Overview must have a good zero-Signal state:

```text
Значимых изменений не обнаружено.
Данные актуальны ...
```

No fabricated positive insight is required to make the screen look populated.

### 15.2 Signals

Signals is an inbox of attention, not another chart gallery.

Card:

- what changed;
- severity;
- period;
- trust/freshness state;
- strongest supported fact;
- Investigation status;
- personal interaction controls.

### 15.3 Investigation detail

```text
Signal summary
  -> What changed
  -> Strongest findings
  -> Factor/segment breakdown
  -> What AERA cannot conclude
  -> Evidence: "Почему AERA так считает?"
  -> Continue with Ask AERA
```

### 15.4 Analytics

Preserve existing analytical capabilities but group them under one Analytics mental model rather than making
all metric families the primary navigation story.

Potential subnavigation:

```text
Метрики
Воронка
Выручка
Клиенты
Источники / атрибуция
```

Compatibility routes can remain while navigation evolves.

### 15.5 Data

Expose:

- freshness;
- data quality;
- mapping/status issues;
- affected metrics;
- remediation links.

Data health is product truth and should not be hidden in generic Settings.

### 15.6 Platform Admin remains separate

The Phase 10 Desktop operator control plane stays outside tenant `WorkspaceProvider` and is not mixed into the
customer Signals navigation.

---

## 16. Native-first onboarding, API-first internals

Architecture remains provider-agnostic/API-first internally.

Primary UX becomes native-first:

```text
Select supported CRM
  -> authorize
  -> capability/schema discovery
  -> proposed mapping/status mapping
  -> user confirmation where needed
  -> historical/initial sync
  -> OnboardingProgress READY
  -> trusted-analysis readiness
```

Advanced connection methods remain:

```text
Universal REST
Generic Webhook
AERA Tracking
```

The website/app must not market a provider as supported until the real connector passes its acceptance gate.

### 16.1 Native connector acceptance gate

A native connector is `SUPPORTED` only after:

- real auth/connect flow;
- connection test;
- initial sync;
- incremental sync/polling;
- pagination/rate-limit handling;
- webhook verification where applicable;
- mapping discovery/status semantics;
- schema drift behavior;
- idempotency/out-of-order behavior;
- history backfill;
- connector-testkit contract tests;
- production-like smoke fixture;
- failure/re-auth recovery.

First native CRM provider is an explicit product decision and is not chosen by this Blueprint.

---

## 17. Notifications: align v1 Phase 11 with Signals

Blueprint v1 Phase 11 Notifications is currently NOT STARTED. V2 should implement it as a general notification
module that can deliver both existing lifecycle alerts and new Signal alerts.

Do not create a separate `signal-notifications` subsystem.

Target notification categories:

```text
SIGNAL
TRIAL
BILLING
INTEGRATION
SECURITY
TEAM
SYSTEM
```

### 17.1 Notification entity

```text
Notification
id
workspace_id nullable
user_id
type
category
title_key
body_key
params jsonb
entity_type nullable
entity_id nullable
severity
created_at
read_at nullable
```

### 17.2 Preferences

Preferences are per user/channel/category, with optional workspace defaults where business policy requires it.

```text
notification_preferences
user_id
workspace_id nullable
channel                  IN_APP | EMAIL | future channel
category
minimum_severity nullable
enabled
quiet_hours jsonb nullable
```

### 17.3 Deliveries

External delivery is a side effect separate from the in-app Notification truth.

```text
notification_deliveries
id
notification_id
channel
idempotency_key UNIQUE
status                   PENDING | SENT | FAILED | SUPPRESSED
provider_message_id nullable
failure_code nullable
created_at
sent_at nullable
```

### 17.4 Signal attention policy

Do not notify on every detection tick.

Notify when policy allows:

- a new warning/critical Signal opens;
- severity materially escalates;
- an Investigation finishes with a materially stronger finding, if enabled;
- a critical DQ condition blocks/suppresses business conclusions.

Do not repeatedly notify unchanged open conditions.

A DQ failure may suppress a business-change alert and instead notify the user that AERA cannot safely make
that conclusion.

First external channel after in-app is an explicit product decision; email is architecturally natural but not
assumed by this Blueprint.

---

## 18. Pricing/commercial migration direction

Existing billing implementation and canonical prices remain authoritative until a separate commercial change
is approved.

Current monthly base prices remain:

```text
START      2,990 RUB
BUSINESS   6,990 RUB
PRO       14,990 RUB
```

Existing CRM capacity/payment/subscription logic is not rewritten by a website copy change.

### 18.1 Product challenge

`AI Actions` are difficult for the primary buyer to predict and should not automatically remain the primary
plan differentiator merely because an earlier planning document contains them.

V2 recommendation for a future commercial decision:

- primary plan dimensions should map to understandable business capacity/service level;
- candidate dimensions: effective CRM/business-source capacity, team limit, refresh cadence, history,
  Investigation depth, reports, notification channels/support;
- AI consumption can remain internal cost control/fair use or a clearly defined secondary entitlement;
- no quota is changed until the backend plan→entitlement matrix and versioned price/catalog migration are
  explicitly approved.

### 18.2 Source-capacity truth

The canonical stack already separates:

```text
Connection != IntegrationSlot
Plan != Entitlements
crm.integrations.max = Effective Entitlement
```

Do not reintroduce a hardcoded `3 sources` assumption into new v2 code. The exact customer-visible capacity is
whatever the approved catalog/entitlements resolve to on the canonical implementation at launch.

The stale planning conflict in `PRICING.md` must be reconciled against the implemented catalog before public
billing launch; it is not resolved by this Blueprint document alone.

---

## 19. Website cross-repo product contract

`AERA-Website` remains isolated from private product code and customer data.

Homepage narrative should mirror:

```text
Notice
  -> Investigate
  -> Evidence
  -> Continue
  -> Connect
```

Target order:

1. Hero built around a proactive Signal.
2. Signal Story — what changed.
3. Investigation Story — strongest supported factors.
4. Proof Chain — why the conclusion is trustworthy.
5. Real shipped product screens using demo data.
6. Native supported integrations first; advanced REST/Webhook below.
7. Ask AERA as continuation, not first requirement.
8. Focused ICP story.
9. Security/trust.
10. Honest pricing.
11. Real access/pilot conversion path only when legal/privacy/destination are ready.

Recommended hero:

> **AERA замечает, когда в бизнесе что-то меняется. И помогает понять почему.**

Demo limitation example:

> **Нельзя сделать вывод о влиянии рекламы: рекламный источник не подключён.**

Website must not show future native connectors/screens/free-input behavior as shipped unless they really are.

---

## 20. Observability and product analytics

Extend current correlation model with:

```text
request_id
sync_job_id
background_job_id
event_id
signal_id
investigation_id
evidence_id
notification_id
notification_delivery_id
```

Operational metrics:

- detection latency after data watermark;
- open Signals by severity/type;
- resolve duration;
- Investigation completed/insufficient/failed rate;
- background job retry/dead-letter rate;
- notification delivery failure rate.

Product metrics:

- Time to First Trusted Analysis;
- Time to First Trusted Signal;
- Signal open rate;
- Investigation open rate;
- Evidence open rate;
- useful/not-useful/false-positive feedback rate;
- Ask continuation rate from Investigation;
- percentage of potential business conclusions suppressed due to DQ;
- onboarding drop-off by existing OnboardingProgress state.

More Signals is not automatically success. The optimization target is **useful attention**.

---

## 21. Failure behavior

### 21.1 Stale source

- keep/create data-quality Signal;
- degrade affected metrics;
- suppress unsupported confident business conclusions;
- identify affected metrics/sources.

### 21.2 Schema/mapping drift

- preserve existing integration/onboarding/runtime action-required semantics;
- create/update data Signal;
- unaffected metrics remain usable;
- never silently remap semantically different fields.

### 21.3 Insufficient history

- current trusted metrics may remain available;
- comparison/trend claims are not fabricated;
- readiness may show BASELINE_COLLECTING;
- Investigation returns INSUFFICIENT_DATA where appropriate.

### 21.4 Conflicting sources

- existing authority policy resolves canonical fact where possible;
- conflict remains in Evidence;
- conclusion is degraded/suppressed when policy threshold requires it.

### 21.5 AI unavailable

Detection, persistent Signals, deterministic Findings/Evidence and normal analytics must continue to work.
Ask/natural-language enhancement degrades gracefully.

### 21.6 Notification provider unavailable

Signal/Notification truth remains durable. Delivery retries independently and cannot create duplicate delivery
business state.

### 21.7 Background worker crash

Leased job is reclaimed after expiry. Re-execution must not duplicate Signal/Investigation/Notification effects.

---

## 22. Security/privacy rules for v2

- Evidence contains minimum necessary analytical facts.
- Notification payloads avoid unnecessary customer PII.
- External notifications link back to authenticated AERA for sensitive detail.
- Signal/Investigation/Evidence reads are workspace-scoped and permission-checked server-side.
- Ask cannot broaden authorization from prompt content.
- customer data/AI-provider retention/subprocessor/model-training behavior must be documented before public AI
  launch.
- platform SUPPORT access remains governed by the existing read-only Phase 10 boundary.
- future support impersonation is unrelated to Ask AERA and remains forbidden until separately designed.

---

## 23. Implementation track after canonical Phase 10

To avoid colliding with historical v1 phase numbering, v2 work uses lettered implementation slices until the
successor Blueprint is formally adopted.

### V2-A — Persistent Signals + Evidence foundation

- persist Signal/user state/feedback/Evidence;
- adapt existing `packages/insights` rules to Detection results;
- no LLM requirement;
- Signal API;
- Signals Desktop page;
- top Signals on Overview;
- deterministic trigger/resolve/hysteresis tests.

### V2-B — Structured Investigations

- Investigation + Finding persistence;
- recipe engine;
- insufficient-data outcomes;
- Investigation detail;
- Evidence drawer;
- links into existing Analytics.

### V2-C — Async analysis + v1 Notification subsystem

- ADR for generic background jobs and transactional outbox;
- post-sync detection scheduling;
- in-app Notification entity/preferences;
- Signal attention policy;
- integrate existing trial/billing/integration/security notification requirements;
- external delivery adapter only after channel decision.

This slice is designed to satisfy/extend the previously unimplemented Blueprint v1 Phase 11 rather than create
parallel notification architecture.

### V2-D — Trusted-analysis activation + native connector UX

- readiness projection on top of existing OnboardingProgress;
- product analytics for Time to First Trusted Analysis;
- first native CRM connector once explicitly selected;
- automatic discovery/mapping UX;
- no change to TrialGrant trigger unless a separate ADR approves it.

### V2-E — Ask AERA

- intent/metric resolution;
- controlled query plans;
- Signal/Investigation context;
- Evidence references;
- no unrestricted SQL.

### V2-F — Website narrative migration

- base work on the current audited Website candidate, not old main;
- proactive hero/Signal story;
- Investigation + Proof Chain;
- real shipped screenshots only;
- native connectors shown only after acceptance;
- Ask remains preview/scripted until true capability exists;
- conversion CTA only after legal/privacy/destination readiness.

### V2-G — Commercial catalog decision

Separate product/ADR work:

- decide user-facing plan dimensions;
- reconcile historical PRICING planning text with implemented billing/catalog truth;
- define full plan→entitlement matrix;
- version/migrate catalog safely;
- update website only after backend truth exists.

---

## 24. Release gates

No v2 runtime slice merges merely because UI exists.

### Database

- clean migration chain from `0001` to current on PGlite and real PostgreSQL;
- global migration-number discipline;
- tenant-isolation tests for every workspace-owned table;
- unique/idempotency constraints proven under concurrency.

### Detection

- deterministic fixtures for each rule;
- trigger + resolve + hysteresis;
- minimum sample/coverage;
- DQ degradation/suppression;
- no unsupported causal wording.

### Background processing

- at-least-once execution + exactly-once business effects;
- lease/retry/dead-letter tests;
- crash between domain commit and scheduling covered by outbox;
- duplicate notification delivery prevented.

### API/AuthZ

- explicit permission checks through central matrix;
- cross-workspace access rejected;
- SUPPORT/ADMIN platform boundaries preserved;
- entitlements enforced server-side;
- Ask context cannot escape tenant/permission scope.

### Desktop

- zero-Signal Overview state;
- open/resolved/degraded Signal states;
- Investigation COMPLETED/INSUFFICIENT_DATA/FAILED/STALE states;
- Evidence keyboard/accessibility path;
- current analytics/billing/team/admin surfaces remain regression-safe.

### Full canonical gate

The existing exact-head runtime gate remains mandatory:

- frozen install;
- format/lint/typecheck;
- unit/integration/contract tests;
- PGlite + PostgreSQL migrations/race tests;
- API flow;
- Desktop + tracking builds;
- Rust fmt/clippy/tests;
- Windows native NSIS build.

A zero-step GitHub job remains infrastructure failure, not green evidence.

---

## 25. Explicitly deferred product decisions

Implementation PRs must not guess these:

1. first native CRM provider;
2. exact Signal thresholds by business vertical beyond current proven rules;
3. exact v2 plan/entitlement matrix;
4. whether/how AI usage is exposed commercially;
5. first external notification channel after in-app;
6. report entitlements and delivery schedule;
7. whether TrialGrant trigger ever moves from first validated business sync to trusted-analysis readiness;
8. future support-session/impersonation design;
9. causal-analysis capability.

Each requires a separate product decision/ADR where it affects an implemented authority boundary.

---

## 26. Definition of done for the first v2 vertical slice

The product has not become signals-first merely because a Signals page exists.

The first architectural proof is complete only when, against a real supported business source:

```text
1. A durable sync succeeds.
2. Canonical analytics + DQ are computed.
3. A deterministic rule detects a real material condition.
4. One persistent Signal is created exactly once.
5. A structured Investigation is built from an allowed recipe.
6. Findings reference immutable Evidence.
7. Overview surfaces the Signal proactively.
8. The member opens it and sees what changed + strongest supported factors.
9. "Почему AERA так считает?" exposes sanitized reproducible evidence.
10. If evidence is insufficient, AERA says so.
11. Repeated sync/evaluation does not duplicate Signal/Investigation/notification business effects.
12. Existing identity/workspace/onboarding/trial/billing/entitlement/admin invariants remain green.
```

That vertical slice is the proof that AERA has evolved from dashboard-first BI into a trustworthy business
monitoring and investigation system without creating a second architecture beside the one already built.
