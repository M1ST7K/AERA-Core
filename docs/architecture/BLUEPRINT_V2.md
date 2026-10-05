# AERA Blueprint v2 — Signals-first product architecture

Status: proposed canonical product/architecture blueprint for the next AERA iteration.

This document evolves the existing AERA architecture. It does **not** replace the canonical data model,
deterministic attribution, trust classes, data-quality propagation, connector isolation, tenant isolation,
or the current modular-monolith deployment model.

The product direction changes from **dashboard-first analytics with insights** to a system that actively
observes the business, detects meaningful changes, investigates them, shows evidence, and gives the user
a controlled way to continue the analysis.

---

## 1. Product definition

### 1.1 Product promise

> **AERA notices when something changes in the business and helps explain why.**

Long-form promise:

> AERA monitors key business metrics, detects meaningful changes, investigates the strongest available
> factors, and shows the evidence behind every conclusion. When the data is insufficient, AERA says so.

### 1.2 Primary product loop

```text
OBSERVE -> DETECT -> INVESTIGATE -> PROVE -> ACT
```

- **Observe** — keep connected business data fresh and trustworthy.
- **Detect** — identify changes that deserve attention.
- **Investigate** — decompose the change into known factors and segments.
- **Prove** — expose metric definition, period, filters, source health, freshness, coverage and limitations.
- **Act** — let a person acknowledge, continue analysis, fix data, share/report, or follow a recommended next step.

### 1.3 Primary ICP for the first go-to-market iteration

Primary champion:
- owner, commercial director, or sales leader;
- small/mid-size company with meaningful CRM activity;
- already looks at business numbers but does not have a mature dedicated BI/data team.

Secondary users:
- finance — definition consistency and evidence;
- analyst — reproducibility, limitations and drill-down;
- operations — source health and data-quality remediation.

The product may support all of these roles, but homepage, onboarding and first-run UX optimize for the
primary champion.

### 1.4 What AERA is not

- Not a free-form LLM connected directly to a database.
- Not a replacement for CRM, ERP, booking or commerce systems.
- Not a causal-inference engine in the MVP.
- Not a generic dashboard builder as the primary value proposition.
- Not a system where an AI model decides whether a business event is important.

---

## 2. Architectural invariants that remain non-negotiable

The current invariants stay in force:

1. Unknown is never presented as zero.
2. Expected revenue is never mixed with confirmed/paid revenue.
3. Provider secrets stay server-side.
4. Raw provider payloads do not leak into client DTOs.
5. Attribution is deterministic.
6. Business metrics carry trust/provenance/freshness.
7. Data-quality degradation propagates to affected metrics and conclusions.
8. Core packages do not depend on provider-specific connectors.
9. Tenant-owned data is workspace-scoped.
10. Critical side effects are idempotent at the database boundary.
11. AI may summarize or continue a controlled investigation, but it may not bypass the semantic layer.
12. AERA never exposes hidden model reasoning. Evidence means inspectable business facts and calculation
    inputs, not chain-of-thought.

---

## 3. Current-to-target architecture

Current conceptual flow:

```text
Sources
  -> ingestion
  -> canonical records
  -> identity / attribution / resolution
  -> metrics
  -> data quality
  -> insights
  -> request-time presentation
```

Target flow:

```text
Sources
  -> ingestion
  -> canonical records
  -> identity / attribution / resolution
  -> metrics
  -> data quality
  -> deterministic detection
  -> persistent Signal
  -> Investigation
  -> Evidence snapshot
  -> in-app / notification / Ask AERA continuation
```

The existing `packages/insights` rules are the starting point for the deterministic detection layer.
Do not throw them away. Split their responsibilities over time into:

- detection rule evaluation;
- Signal construction;
- Investigation construction;
- presentation copy.

---

## 4. Canonical product language

### Signal

A persistent, evidence-backed business condition that deserves attention.

Examples:
- verified revenue dropped materially;
- lead-to-outcome conversion dropped;
- cancellation rate spiked;
- a source became stale;
- attribution coverage fell below an acceptable boundary;
- schema mapping broke.

A Signal is **not** a generated paragraph.

### Investigation

A structured analysis attached to a Signal. It attempts to answer:

1. what changed;
2. where it changed;
3. which known factors contributed most;
4. what evidence supports the findings;
5. what AERA cannot conclude.

### Finding

A typed statement inside an Investigation.

Allowed finding classes:

```text
OBSERVATION
CONTRIBUTION
CORRELATION
HYPOTHESIS
```

Reserve `CAUSAL` in the type system if useful for future work, but **the MVP must never emit it**.

Examples:

- OBSERVATION: `Verified revenue is 12.4% lower than the comparison period.`
- CONTRIBUTION: `New customers are the strongest negative customer-segment contribution.`
- CORRELATION: `Average order value also declined during the same period.`
- HYPOTHESIS: `The decline may be related to acquisition performance, but ad-platform data is not connected.`

### Evidence

Inspectable facts that make a Signal or Finding reproducible:

- metric definition/version;
- current/comparison period;
- filters and dimensions;
- current and comparison values;
- contributing source(s);
- source freshness;
- trust class;
- attribution/identity coverage where applicable;
- relevant data-quality issues;
- calculation/rule version;
- explicit limitations.

### Action

A user-visible next step. In the MVP AERA does not silently mutate customer systems.

Examples:
- open revenue analysis;
- inspect a segment;
- fix mapping;
- reconnect a source;
- continue in Ask AERA;
- acknowledge/snooze a Signal;
- export/share a report.

---

## 5. Signal lifecycle

Workspace-level Signal lifecycle:

```text
OPEN -> RESOLVED
OPEN -> SUPERSEDED
```

`ACKNOWLEDGED`, `SNOOZED` and `DISMISSED` are **user state**, not workspace truth.
One user dismissing a Signal must not hide it for everyone else.

Resolution rules:
- a business Signal resolves only when the deterministic rule no longer triggers for the required
  hysteresis window;
- a data-quality Signal resolves only when the underlying quality condition is repaired;
- acknowledgement never resolves a Signal;
- an updated severity does not create a duplicate Signal when the fingerprint is unchanged.

### 5.1 Anti-flapping

Every detection rule must define, where relevant:

- trigger threshold;
- resolve threshold;
- minimum sample / coverage;
- minimum persistence window;
- cooldown / repeat-notification policy.

Example:

```text
trigger: revenue delta <= -10%
resolve: revenue delta > -6%
minimum evidence: verified revenue available in both periods
```

This prevents a metric around -10% from opening/resolving every refresh.

---

## 6. Database model

All new tenant-owned tables carry `workspace_id`.
JSONB is allowed for structured variable snapshots, not for core relational identity or lifecycle state.

### 6.1 `signals`

```text
id                    text PK
workspace_id          text FK
fingerprint           text
signal_type           text
metric_key            text nullable
severity              info | warning | critical
trust_class           VERIFIED | ATTRIBUTED | DERIVED | DEGRADED | UNAVAILABLE
status                open | resolved | superseded
magnitude             numeric nullable
period_from           timestamptz
period_to             timestamptz
comparison_from       timestamptz nullable
comparison_to         timestamptz nullable
first_detected_at     timestamptz
last_detected_at      timestamptz
resolved_at           timestamptz nullable
rule_version          integer
analysis_watermark    text
latest_evidence_id    text nullable
created_at            timestamptz
updated_at            timestamptz
```

Required indexes/constraints:

- `(workspace_id, status, severity, last_detected_at)`;
- `(workspace_id, signal_type, metric_key)`;
- one active Signal per deterministic fingerprint using a partial unique index for `status='open'`;
- fingerprint generation must be deterministic and documented per rule.

### 6.2 `signal_user_states`

```text
workspace_id          text FK
signal_id             text FK
user_id               text
acknowledged_at       timestamptz nullable
snoozed_until         timestamptz nullable
dismissed_at          timestamptz nullable
last_viewed_at        timestamptz nullable
```

Primary key: `(signal_id, user_id)`.

### 6.3 `signal_feedback`

Used to measure false positives and usefulness without changing analytical truth.

```text
id                    text PK
workspace_id          text FK
signal_id             text FK
user_id               text
rating                useful | not_useful | false_positive
reason_code           text nullable
comment               text nullable
created_at            timestamptz
```

Never feed arbitrary free-text feedback directly into detection logic automatically.

### 6.4 `investigations`

```text
id                    text PK
workspace_id          text FK
signal_id             text FK nullable
status                queued | running | completed | insufficient_data | failed | stale
metric_key            text nullable
period_from           timestamptz
period_to             timestamptz
comparison_from       timestamptz nullable
comparison_to         timestamptz nullable
analysis_watermark    text
analysis_version      integer
summary               text nullable
limitations           jsonb
created_at            timestamptz
completed_at          timestamptz nullable
```

A Signal may have multiple Investigation versions over time. The client uses the latest non-stale completed
version unless the user explicitly opens history.

### 6.5 `investigation_findings`

```text
id                    text PK
workspace_id          text FK
investigation_id      text FK
rank                  integer
finding_type          observation | contribution | correlation | hypothesis
metric_key            text nullable
dimension_key         text nullable
dimension_value       text nullable
current_value         numeric nullable
comparison_value      numeric nullable
delta                 numeric nullable
contribution          numeric nullable
trust_class           text
statement_key         text nullable
statement_params      jsonb
limitations           jsonb
evidence_snapshot_id  text FK
created_at            timestamptz
```

Core analytical facts should be stored in typed fields. Natural-language copy is presentation.

### 6.6 `evidence_snapshots`

Evidence is immutable after creation.

```text
id                    text PK
workspace_id          text FK
subject_type          signal | finding | ask_answer
subject_id            text
metric_key            text nullable
metric_definition     jsonb
period                 jsonb
comparison_period      jsonb nullable
filters                jsonb
dimensions             jsonb
values                 jsonb
source_facts           jsonb
freshness              jsonb
coverage               jsonb
trust_class            text
data_quality_issues    jsonb
calculation_version    integer
limitations            jsonb
created_at             timestamptz
```

No raw provider payloads, secrets or unnecessary PII are copied into Evidence.

### 6.7 `background_jobs`

Do **not** overload the existing connection-scoped `sync_jobs` table with analytical work.
Keep durable sync semantics intact and add a generic durable queue for workspace analysis work.

```text
id                    text PK
workspace_id          text FK
job_type              text
idempotency_key       text UNIQUE
state                 queued | running | succeeded | failed | dead_lettered | cancelled
payload               jsonb
attempt_count         integer
max_attempts           integer
available_at          timestamptz
lease_owner           text nullable
lease_expires_at      timestamptz nullable
last_error_code       text nullable
created_at            timestamptz
updated_at            timestamptz
completed_at          timestamptz nullable
```

Execution is at-least-once. Business effects are exactly-once through unique domain constraints and
idempotency keys.

### 6.8 `domain_outbox`

Use a transactional outbox for asynchronous domain effects that must not be lost between DB commit and
worker scheduling.

```text
id                    text PK
workspace_id          text nullable
event_type            text
aggregate_type        text
aggregate_id          text
payload               jsonb
created_at            timestamptz
published_at          timestamptz nullable
attempt_count         integer
```

### 6.9 `notification_preferences`

Target model, even if only in-app is implemented first:

```text
workspace_id
user_id
channel               in_app | email | telegram
minimum_severity      info | warning | critical
enabled                boolean
quiet_hours            jsonb nullable
created_at
updated_at
```

### 6.10 `notification_deliveries`

```text
id
workspace_id
signal_id nullable
user_id
channel
idempotency_key UNIQUE
status                 pending | sent | failed | suppressed
provider_message_id nullable
failure_code nullable
created_at
sent_at nullable
```

### 6.11 `onboarding_states`

Persist onboarding server-side. Desktop local state is never the source of truth.

```text
workspace_id          PK
state                 text
primary_connection_id text nullable
mapping_confirmed_at  timestamptz nullable
initial_sync_at       timestamptz nullable
data_ready_at         timestamptz nullable
first_analysis_at     timestamptz nullable
activated_at          timestamptz nullable
updated_at            timestamptz
```

---

## 7. Detection engine

### 7.1 Deterministic rule contract

Refactor/extend `packages/insights` toward a contract similar to:

```ts
type DetectionRule = {
  key: SignalType
  version: number
  requiredMetrics: MetricKey[]
  minimumCoverage?: number
  evaluate(context: DetectionContext): DetectionResult | null
  resolve(context: DetectionContext, openSignal: Signal): boolean
}
```

A rule result contains:

```text
fingerprint
severity
metric
magnitude
period/comparison
affected dimensions
evidence inputs
recommended investigation recipe
```

### 7.2 Attention score

The MVP may calculate an internal deterministic priority score using only explicit factors:

```text
priority =
  metric_weight
  * normalized_magnitude
  * trust_weight
  * coverage_weight
  * persistence_weight
```

Rules:
- metric weight comes from product defaults or explicit workspace/watchlist configuration;
- an LLM never supplies this score;
- DEGRADED/UNAVAILABLE evidence can reduce or suppress business-change notifications;
- data-quality Signals remain visible even when they suppress a business conclusion.

### 7.3 Initial Signal catalog

Reuse current insight coverage before inventing new categories:

Business:
- REVENUE_DROP
- LEAD_TO_OUTCOME_DROP
- OUTCOME_COMPLETION_DROP
- AVERAGE_VALUE_DROP
- CANCELLATION_SPIKE
- SOURCE_QUALITY_GAP

Data/trust:
- ATTRIBUTION_COVERAGE_LOW
- CONNECTION_STALE
- SCHEMA_MAPPING_BROKEN
- UNMATCHED_PAYMENT_SPIKE
- CROSS_SOURCE_CONFLICT_SPIKE

Later additions require a documented rule, evidence contract and test fixture.

---

## 8. Investigation engine

Investigation is recipe-driven, not free-form autonomous reasoning.

### 8.1 Initial investigation recipes

#### Revenue change

Try, if capabilities permit:
- order/outcome count contribution;
- average verified value contribution;
- new vs repeat customer split;
- channel/source split;
- product/category split;
- region/location split;
- data-quality and attribution checks.

#### Funnel/conversion change

Try:
- stage-by-stage conversion deltas;
- volume vs rate decomposition;
- source/channel split;
- customer/new-lead segments;
- data-quality checks.

#### Cancellation spike

Try:
- count and rate decomposition;
- product/location/source splits;
- mapping/state-quality checks.

#### Data-quality Signal

Try:
- affected source;
- affected metrics;
- freshness gap;
- missing/unmapped fields;
- earliest detected time;
- remediation action.

### 8.2 Insufficient-data behavior

An Investigation ends as `insufficient_data` when the required evidence gate fails.
The UI must say:

- what AERA knows;
- what it cannot conclude;
- what additional source/history/field would make the analysis possible.

Do not generate a speculative replacement conclusion.

### 8.3 Causality rule

MVP findings never claim causality.
Words equivalent to "caused by" / "because of" are allowed only when the underlying finding class supports
that strength of claim. For MVP product copy prefer:

- `main contribution`;
- `strongest available factor`;
- `changed at the same time`;
- `possible explanation`.

---

## 9. Ask AERA architecture

Ask AERA is a second entry point into the same analytical engine, not a separate truth system.

Required flow:

```text
user question
  -> intent parser
  -> metric/dimension resolution
  -> controlled query plan
  -> semantic layer
  -> optional existing Signal / Investigation context
  -> evidence-backed result
  -> natural-language presentation
```

Forbidden:
- unrestricted LLM-generated SQL against production tables;
- arbitrary access to raw provider payloads;
- an answer without an evidence/limitation object;
- claiming a metric that the semantic catalog does not know.

Ask context may include:

```text
workspace
period
active Signal
active Investigation
selected metric
selected segment
```

If a user asks from an Investigation screen, the conversation should continue that Investigation rather than
start from an empty context.

---

## 10. Worker topology and jobs

Keep the existing durable sync worker and `sync_jobs` behavior.
Add a durable analytical worker loop over `background_jobs`.

### 10.1 Job types

```text
analysis.detect_signals
analysis.build_investigation
analysis.refresh_signal
onboarding.evaluate_readiness
notifications.deliver
outbox.publish
```

Potential later jobs:

```text
reports.generate
reports.deliver
analysis.build_daily_digest
```

### 10.2 Core async sequence

```text
sync job succeeds
  -> transactional event: SYNC_COMPLETED
  -> outbox
  -> enqueue analysis.detect_signals(workspace, data watermark)
  -> evaluate semantic analysis + DQ
  -> create/update/resolve Signals idempotently
  -> for eligible new/escalated Signal:
       enqueue analysis.build_investigation
  -> Investigation completes
  -> create SIGNAL_READY / INVESTIGATION_COMPLETED event
  -> notification policy decides whether delivery is allowed
```

### 10.3 Idempotency keys

Examples:

```text
detect:<workspace>:<analysis_watermark>:<rules_version>
investigation:<signal_id>:<signal_version>:<analysis_watermark>
notification:<signal_id>:<signal_version>:<user>:<channel>
onboarding-readiness:<workspace>:<analysis_watermark>
```

---

## 11. Domain events

Canonical target event names:

```text
USER_REGISTERED
WORKSPACE_CREATED
CONNECTION_CREATED
CONNECTION_AUTHORIZED
MAPPING_CONFIRMED
INITIAL_SYNC_STARTED
INITIAL_SYNC_COMPLETED
SYNC_COMPLETED
DATA_QUALITY_DEGRADED
DATA_QUALITY_RECOVERED
FIRST_TRUSTED_ANALYSIS_READY
WORKSPACE_ACTIVATED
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
SIGNAL_DISMISSED
NOTIFICATION_REQUESTED
NOTIFICATION_SENT
NOTIFICATION_FAILED
TRIAL_STARTED
ENTITLEMENTS_CHANGED
```

Every critical event carries:

```text
event_id
workspace_id
aggregate_id
occurred_at
request_id/job_id where applicable
schema_version
```

---

## 12. Onboarding state machine

Do not make trial activation depend on an anomaly existing. A healthy/quiet business may have no Signal.
Instead define a trusted-analysis readiness event.

Target state machine:

```text
WORKSPACE_CREATED
  -> SOURCE_SELECTED
  -> SOURCE_AUTHORIZED
  -> CONNECTION_TESTED
  -> MAPPING_REQUIRED
  -> MAPPING_CONFIRMED
  -> INITIAL_SYNC_RUNNING
  -> DATA_VALIDATING
  -> BASELINE_BUILDING
  -> FIRST_TRUSTED_ANALYSIS_READY
  -> ACTIVATED
```

Recoverable side states:

```text
AUTH_REQUIRED
MAPPING_ACTION_REQUIRED
SYNC_FAILED_RETRYABLE
SYNC_FAILED_MANUAL
DATA_DEGRADED
INSUFFICIENT_HISTORY
```

### 12.1 `FIRST_TRUSTED_ANALYSIS_READY` criteria

All must be true:

1. at least one business source is active;
2. initial sync has completed successfully;
3. required mapping is confirmed;
4. at least one primary KPI is available;
5. that KPI is not `UNAVAILABLE` and is not blocked by critical DQ;
6. evidence includes source, freshness, period and calculation version;
7. if comparison history exists, comparison metrics are available; otherwise the UI explicitly marks baseline
   collection rather than inventing a trend.

### 12.2 Trial start

Recommended target rule:

```text
TRIAL_STARTED := first transition to ACTIVATED / FIRST_TRUSTED_ANALYSIS_READY
```

Not registration time. Not OAuth callback time. Not first app launch.

The existing pricing document remains historical planning until billing work explicitly migrates to this rule.

### 12.3 Activation KPI

Primary onboarding metric:

```text
Time to First Trusted Analysis
```

Product target to validate: under 15 minutes for a native CRM connector on a typical supported account.

Secondary metric:

```text
Time to First Trusted Signal
```

This is measured when a real personalized Signal is first produced, but it does not gate activation.

---

## 13. API v1 target surface

Existing endpoints remain compatible during migration.
New resources are additive first.

### 13.1 Overview

```http
GET /v1/workspaces/:workspaceId/overview
```

Returns:
- attention summary (`newSinceLastVisit`, open critical/warning counts);
- top open Signals;
- compact trusted KPI summary;
- data-health summary;
- generated-at / freshness metadata.

Existing `/dashboard` remains during transition and can later become an Analytics endpoint.

### 13.2 Signals

```http
GET  /v1/workspaces/:workspaceId/signals
GET  /v1/workspaces/:workspaceId/signals/:signalId
POST /v1/workspaces/:workspaceId/signals/:signalId/acknowledge
POST /v1/workspaces/:workspaceId/signals/:signalId/snooze
POST /v1/workspaces/:workspaceId/signals/:signalId/dismiss
POST /v1/workspaces/:workspaceId/signals/:signalId/feedback
```

Query filters:

```text
status
severity
type
from/to
includeResolved
```

### 13.3 Investigations

```http
GET  /v1/workspaces/:workspaceId/investigations
GET  /v1/workspaces/:workspaceId/investigations/:investigationId
POST /v1/workspaces/:workspaceId/signals/:signalId/investigations
```

Manual rebuild is owner/admin only and should normally be unnecessary.

### 13.4 Evidence

```http
GET /v1/workspaces/:workspaceId/evidence/:evidenceId
```

Evidence endpoints return sanitized structured facts only.

### 13.5 Ask AERA

Target contract:

```http
POST /v1/workspaces/:workspaceId/ask
```

Body:

```json
{
  "question": "Что произошло с повторными клиентами?",
  "context": {
    "signalId": "optional",
    "investigationId": "optional",
    "period": "optional"
  }
}
```

Response includes:

```text
answer
findingType(s)
metric references
limitations
evidence references
interpreted question / filters
```

### 13.6 Onboarding

```http
GET  /v1/workspaces/:workspaceId/onboarding
POST /v1/workspaces/:workspaceId/onboarding/advance
```

Prefer server-derived transitions where possible. The client must not be able to claim `ACTIVATED` without
server readiness checks.

### 13.7 Notifications

```http
GET /v1/workspaces/:workspaceId/notification-preferences
PUT /v1/workspaces/:workspaceId/notification-preferences
```

---

## 14. Guards and authorization

Target logical guards:

```text
Guest
Authenticated
VerifiedEmail            (when verification is implemented)
WorkspaceMember
WorkspaceRole(owner/admin/viewer)
OnboardingAccess
Entitlement
DataReadiness
SubscriptionAccess
Admin
```

Rules:

- membership is always server-resolved from the session;
- `viewer` can read Signals, Investigations and Evidence;
- `admin` can manage connections, mappings, notification defaults and investigation rebuilds;
- `owner` can manage billing, members, workspace settings and destructive actions;
- Signal acknowledgement/dismiss/snooze is personal user state and allowed to viewers;
- DataReadiness is a product-state guard, not a security boundary;
- no client route may infer an entitlement from plan name alone.

### 14.1 Subscription access modes

Target product access states:

```text
FULL
READ_ONLY
BLOCKED
```

Expired/grace-state users may retain read access to historical Signals/Investigations according to billing
policy, while new ingestion/analysis may be stopped. Billing implementation must define this explicitly.

---

## 15. Desktop information architecture

Target primary navigation:

```text
Обзор
Сигналы
Аналитика
Исследования
Ask AERA
Отчёты
────────
Данные
Интеграции
Настройки
```

Do not implement every route at once if the underlying capability is not ready. The order is the target IA.

### 15.1 Overview

Primary question:

> Что требует внимания сейчас?

Composition:

1. greeting / change since last visit;
2. critical/warning Signal stack;
3. data-health interruption if evidence is degraded;
4. trusted KPI summary;
5. recent resolved Signals;
6. quick entry to Ask AERA.

Example:

```text
С прошлого визита произошло 3 значимых изменения.

Продажи ↓ 14,2%
Главный доступный фактор: новые клиенты
Данные актуальны 4 минуты назад
[Разобрать]
```

### 15.2 Signals

A focused inbox, not another chart page.

Filters:
- new/open/resolved;
- severity;
- business vs data-quality;
- metric/type.

Signal card includes:
- what changed;
- period;
- severity;
- trust/data-health state;
- one strongest currently known fact;
- investigation status;
- acknowledgement/snooze controls.

### 15.3 Investigation detail

Layout:

```text
Signal summary
  -> What changed
  -> Strongest findings
  -> Factor/segment decomposition
  -> What AERA cannot conclude
  -> Evidence / "Почему AERA так считает?"
  -> Continue with Ask AERA
```

### 15.4 Analytics

Preserve current analytical pages, but move them under an Analytics information architecture rather than
making each metric family a top-level navigation item.

Suggested subnavigation:

```text
Обзор метрик
Воронка
Выручка
Клиенты
Источники / атрибуция
```

Existing `/funnel`, `/revenue`, `/customers`, `/sources` can remain as compatibility routes during migration.

### 15.5 Data

Combine the user mental model of:
- freshness;
- mapping;
- data quality;
- affected metrics.

Do not hide DQ in settings. Data health is product truth.

### 15.6 Integrations

Primary UX path is native connector onboarding.
Generic REST/Webhook/Tracking remain advanced connection methods.

---

## 16. Native connector strategy

Architecture remains API-first internally, but onboarding becomes native-first.

Recommended order:

```text
Supported native CRM connector(s)
  -> automatic capability discovery
  -> proposed field/status mapping
  -> user confirmation
  -> historical sync
  -> readiness analysis
```

Advanced path:

```text
REST API
Generic Webhook
AERA Tracking
```

Do not market advanced integration work as the default self-service path for the primary ICP.

### 16.1 Connector acceptance gate

A native connector is not "supported" until it passes:

- auth/connect test;
- initial + incremental sync;
- pagination/rate-limit behavior;
- webhook verification where supported;
- mapping discovery;
- schema-drift handling;
- idempotency contract;
- history backfill;
- connector-testkit contract tests;
- production-like smoke fixture.

---

## 17. Notifications and proactive product behavior

In-app Signals are mandatory.
External delivery is secondary and must respect attention policy.

Notification decision rules:

- do not notify on every evaluation;
- notify new warning/critical Signals;
- notify severity escalation;
- optionally notify material finding changes;
- suppress business-change alerts when evidence is critically degraded;
- prefer a DQ alert explaining why a business conclusion was suppressed;
- respect per-user minimum severity and quiet hours.

Daily digests can be added after per-Signal quality is proven.

---

## 18. Pricing and entitlement direction

The existing `docs/product/PRICING.md` remains a historical planning source until billing migration is
explicitly approved. Do not silently reinterpret its AI Action limits.

Blueprint v2 recommendation:

- AI Actions should **not** be the primary user-facing difference between plans;
- commercial dimensions should map to understandable business capacity and service level;
- likely dimensions: business sources, users, refresh cadence, retained history, advanced Investigation
  capabilities, reports, notification channels, permissions/support;
- AI usage may remain an internal cost-control/fair-use entitlement or a secondary transparent limit;
- plan prices may stay 2,990 / 6,990 / 14,990 RUB during validation, but quota details require a separate
  product decision before billing is implemented;
- technical source limit and commercial source entitlement must become one explicit catalog rule before launch.

Target server model:

```text
plan_catalog
plan_prices
subscriptions
subscription_items
entitlement_grants
trial_grants
```

Desktop consumes `/me/entitlements` (or equivalent); it never hardcodes plan truth.

---

## 19. Website product narrative (canonical cross-repo contract)

`AERA-Website` remains isolated from private product code and production data.
The marketing site must reflect the same loop:

```text
Notice -> Investigate -> Evidence -> Continue -> Connect
```

### 19.1 Homepage target order

```text
1. Hero: AERA noticed a meaningful change
2. Signal Story: what changed
3. Investigation Story: where / strongest available factors
4. Proof Chain: why the conclusion is trustworthy
5. Product Screens: real UI, demo data
6. Native Integrations first; REST/Webhook as advanced
7. Ask AERA: continue the investigation
8. ICP: owner / commercial or sales leader first
9. Security & trust
10. Pricing / commercial clarity
11. Early access / pilot conversion CTA
12. Footer
```

### 19.2 Homepage messaging

Recommended hero:

> **AERA замечает, когда в бизнесе что-то меняется. И помогает понять почему.**

Supporting copy:

> Подключите CRM. AERA следит за ключевыми показателями, находит значимые изменения и показывает
> доказательства каждого вывода.

Primary CTA:

```text
Посмотреть, как AERA находит проблему
```

Secondary CTA:

```text
Изучить продукт
```

### 19.3 Website demo rule

The homepage story can behave like one complete Investigation, but it remains fictional/demo data.
It must not call a production customer API or pretend to be a live customer workspace.

Required demo sequence:

```text
Signal
  "Выручка -12,4%"

Investigation
  "Новые клиенты -18%"
  "Заказы -6%"
  "Средний чек -6,8%"

Evidence
  period
  metric definition
  source freshness
  coverage
  limitations

Limitation
  "Нельзя сделать вывод о рекламе: рекламный источник не подключён."
```

### 19.4 Ask AERA position

Ask AERA appears after the proactive Signal/Investigation story.
Message:

> **Хотите разобраться глубже — спросите AERA.**

The demo may offer typed example questions. If free text is not truly processed, the UI must not visually
pretend that arbitrary input is supported.

### 19.5 Integrations position

Marketing hierarchy:

```text
Native supported systems
  -> "подключить за несколько минут"

Advanced
  -> REST API
  -> Webhook
  -> AERA Tracking
```

`API-first` remains an architectural advantage, not the first onboarding burden shown to a non-technical buyer.

### 19.6 Conversion endpoint

The site must no longer end the high-intent journey at a demo dead end.
Before public self-service launch, provide a real conversion path such as:

```text
Получить ранний доступ
Подключить компанию в пилот
```

Do not collect personal data until the privacy/legal/retention path for that form is implemented.

---

## 20. Target AERA-Website source structure

The website does not require a repository rewrite. Keep route/section ownership and evolve components:

```text
src/
  app/
    (marketing)/
      page.tsx
    product/
      page.tsx
    solutions/
      page.tsx
      [slug]/page.tsx
    integrations/
      page.tsx
      [slug]/page.tsx
    pricing/
      page.tsx
    security/
      page.tsx
    resources/
      page.tsx
    early-access/
      page.tsx

  components/
    navigation/
      SiteHeader.tsx

    sections/
      home/
        HeroSignalSection.tsx
        SignalStorySection.tsx
        InvestigationStorySection.tsx
        ProofChainSection.tsx
        ProductProofSection.tsx
        NativeIntegrationsSection.tsx
        AskFollowupSection.tsx
        IcpSection.tsx
        TrustSection.tsx
        EarlyAccessSection.tsx

      product/
        ProductHeroSection.tsx
        ProductLoopSection.tsx
        SignalsSection.tsx
        InvestigationsSection.tsx
        EvidenceSection.tsx
        AskSection.tsx
        DataHealthSection.tsx

      pricing/
      security/
      integrations/

    product-demo/
      signal/
        SignalCardDemo.tsx
        SignalInboxDemo.tsx
      investigation/
        InvestigationDemo.tsx
        FactorBreakdownDemo.tsx
      evidence/
        EvidenceDrawerDemo.tsx
      ask/
        AskAeraDemo.tsx

    ui/

  content/
    home.ts
    product.ts
    solutions.ts
    integrations.ts
    pricing.ts
    security.ts
    early-access.ts

  config/
    site.ts
    navigation.ts

  lib/
    routes.ts
    metadata.ts
```

Existing generic section components can be migrated gradually. Do not duplicate identical sections solely to
match the directory proposal.

---

## 21. Website navigation target

Recommended public navigation:

```text
Продукт
Решения
Интеграции
Цены
Безопасность
```

Primary header CTA:

```text
Посмотреть демо
```

When pilot conversion is ready, test:

```text
Получить доступ
```

Do not add a crowded role menu to the header. Role/use-case depth stays under `Решения`.

---

## 22. Observability

Extend current request/job IDs with product-analysis identifiers:

```text
request_id
sync_job_id
background_job_id
event_id
signal_id
investigation_id
evidence_id
notification_delivery_id
```

Operational metrics:

```text
sync success / lag
detection latency
signals created per workspace/day
open signal count
signal resolve time
investigation completion / insufficient-data / failure rate
notification delivery failure rate
```

Product metrics:

```text
Time to First Trusted Analysis
Time to First Trusted Signal
onboarding step drop-off
Signal open rate
Investigation open rate
Evidence open rate
Signal useful / not useful / false-positive rate
Ask continuation rate from Investigation
percentage of business Signals suppressed by DQ
```

A high Signal count is not automatically success. The goal is useful attention, not alert volume.

---

## 23. Failure behavior

### Stale source

- generate/maintain a DQ Signal;
- degrade affected metrics;
- suppress unsupported business-change claims;
- explain which conclusions are affected.

### Schema drift

- set connection to action-required where appropriate;
- emit mapping/data Signal;
- keep unaffected metrics usable;
- never silently remap a field with a different semantic meaning.

### Insufficient history

- no fake comparison;
- mark baseline collection;
- allow current-period trusted metrics;
- Investigation returns `insufficient_data` for trend claims.

### Conflicting sources

- authority policy decides the canonical fact;
- preserve conflict evidence;
- degrade/flag affected conclusion when conflict exceeds policy threshold.

### AI unavailable

Core detection, Signals, deterministic findings and Evidence must continue to work.
Natural-language enhancement / Ask AERA may show a graceful unavailable state.

### Notification provider unavailable

Signal creation is unaffected. Delivery retries independently using its idempotency key.

---

## 24. Security and privacy additions

For Signals/Investigations:

- evidence contains only the minimum facts needed to prove the analytical result;
- notification payloads avoid unnecessary customer PII;
- external notification links require authenticated access to full evidence;
- Signal/Investigation access is workspace-bound and role-checked server-side;
- generated Ask text is not allowed to broaden authorization scope;
- model-provider boundaries, retention and subprocessors must be documented before public AI launch.

---

## 25. Migration plan

### Phase 0 — documentation and contracts

- approve this Blueprint;
- keep existing production behavior unchanged;
- add ADRs for Signal persistence, generic background jobs and outbox;
- reconcile pricing/trial docs explicitly.

### Phase 1 — persistent Signals

- add `signals`, `signal_user_states`, `evidence_snapshots`, `signal_feedback`;
- adapt current insight rules to deterministic Signal results;
- add Signal API;
- build Signals desktop page;
- integrate top Signals into Overview.

### Phase 2 — Investigations

- add `investigations`, `investigation_findings`;
- add recipe-driven investigation engine;
- build Investigation detail and Evidence drawer;
- connect existing Analytics drill-downs.

### Phase 3 — async analysis

- add `background_jobs` and `domain_outbox`;
- trigger detection after durable sync;
- add anti-flapping / hysteresis / cooldown;
- make new Signals proactive without requiring dashboard requests.

### Phase 4 — onboarding activation

- persist onboarding state;
- implement `FIRST_TRUSTED_ANALYSIS_READY`;
- native CRM connector path;
- measure Time to First Trusted Analysis;
- move trial start to server-side activation when billing/trial state is implemented.

### Phase 5 — Ask AERA

- controlled intent/query plans only;
- Investigation context;
- Evidence references on every answer;
- no free SQL.

### Phase 6 — notifications and reports

- notification preferences/deliveries;
- email or other approved channels;
- digests after Signal precision is validated.

### Phase 7 — website migration

- hero becomes proactive Signal story;
- investigation/evidence narrative;
- Ask AERA moves after proactive value;
- native integrations become primary;
- add real early-access/pilot conversion path;
- update pricing narrative after commercial catalog decision.

---

## 26. Release gates for Blueprint v2 work

No Blueprint v2 code merges unless relevant gates pass.

### Database

- migrations from `0001 -> current` succeed on clean PostgreSQL;
- migration rollback/recovery strategy documented where destructive;
- tenant scope test for every new tenant-owned table;
- open-Signal uniqueness/idempotency tests.

### Detection

- deterministic fixtures for every Signal rule;
- trigger + resolve + hysteresis tests;
- DQ suppression/degradation tests;
- no causal wording from unsupported finding types.

### Worker

- duplicate jobs produce one business effect;
- lease/retry/dead-letter tests;
- outbox event cannot be lost after domain commit;
- notification retries do not duplicate delivery business state.

### API

- role/membership tests;
- Signal lifecycle acceptance flow;
- Investigation/evidence access tests;
- Ask context cannot escape workspace authorization.

### Desktop

- Overview loads when there are zero Signals;
- Signals page handles open/resolved/degraded states;
- Investigation handles `completed`, `insufficient_data`, `failed`, `stale`;
- keyboard/accessibility path to Evidence;
- current Analytics routes remain functional during migration.

### Website

- every product claim maps to implemented or explicitly labelled planned behavior;
- demo data is visibly fictional/demo;
- no fake free-text Ask input;
- conversion CTA has a real destination;
- responsive/accessibility/SEO regression gate passes.

---

## 27. Product decisions explicitly deferred

The following must not be guessed in implementation PRs:

1. exact v2 per-plan quotas;
2. whether Pro expands business-source capacity beyond the current technical limit of 3;
3. first native CRM connector(s) to support;
4. first external notification channel after in-app;
5. exact false-positive thresholds for each business vertical;
6. whether reports are included in all plans or plan-gated;
7. final email verification / SSO timeline.

Each becomes a separate explicit product/ADR decision.

---

## 28. Definition of done for the new product loop

Blueprint v2 is not considered implemented because a Signals page exists.
The first complete vertical slice is done only when this works against a real supported source:

```text
1. Source sync completes.
2. Canonical data/metrics/DQ are computed.
3. A deterministic rule detects a real change.
4. One persistent Signal is created exactly once.
5. Investigation is built from controlled recipes.
6. Findings reference immutable Evidence.
7. Desktop Overview surfaces the Signal.
8. User opens the Investigation and can inspect "Почему AERA так считает?".
9. If evidence is insufficient, AERA says so instead of filling the gap.
10. A repeated sync does not duplicate the Signal or side effects.
```

That vertical slice is the architectural proof that AERA has moved from dashboard-first BI to a trustworthy
business monitoring and investigation system.
