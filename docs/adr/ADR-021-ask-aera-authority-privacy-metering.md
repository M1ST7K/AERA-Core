# ADR-021: Ask AERA uses separate AI authority, bounded safe evidence and validated citations

Status: **Accepted**  
Date: 2026-10-13

## Context

Blueprint V2.3 introduces the first external-model reasoning path in AERA. Existing analytics,
Signals, Evidence and Investigations are already server-owned and provider-neutral; an AI model must
reason over those authorities rather than become a new source of business truth.

AERA already has product access, workspace RBAC, paid subscription periods, versioned plan prices,
content-addressed Evidence and durable Investigation snapshots. It does **not** yet have a paid AI
usage authority, provider adapter, prompt/response retention policy or Ask-specific citation
validation.

`docs/product/PRICING.md` is the accepted commercial planning source and currently specifies monthly
included AI Actions of 2,000 / 10,000 / 50,000 for Start / Business / Pro. It also lists future
AI top-up packs but explicitly states that metering/charging and automatic top-up are not yet
implemented.

The legacy `WorkspaceEntitlements.aiEnabled` field is a technical workspace field. It is not tied to
the purchased/versioned billing offer and therefore cannot become payment authority for Ask AERA.

## Decision

### 1. Ask AERA is read-only reasoning over existing authority

V2.3 may:

- read server-authorized provider-neutral Evidence;
- read server-generated Signal metadata and Evidence references;
- optionally read immutable server-generated Signal/Evidence snapshots attached to an authorized
  Investigation;
- return cited explanatory/advisory content and recommended AERA views.

V2.3 may **not**:

- call CRM/provider APIs;
- write CRM/provider data;
- create canonical Signals or Evidence from model output;
- change subscription/trial/permissions/entitlements;
- execute tools, web search, MCP, code, connectors or provider actions through the model.

### 2. Explicit authority order

Add workspace permission `ai.ask`.

Initial role grants:

- owner: `ai.ask`;
- admin: `ai.ask`;
- member: `ai.ask`.

This mirrors current analytics-read collaboration while preserving an explicit permission boundary.
Current active workspace membership is always required; Investigation ownership never bypasses it.

Ask authority order is:

```text
authenticated session
→ active workspace membership
→ ai.ask
→ active workspace
→ effective product access == FULL
→ paid AI allowance / usage budget
→ authorized Evidence retrieval
→ model invocation
→ server citation/shape validation
→ AI Action consumption
```

`READ_ONLY` does not permit paid inference in V2.3. `BLOCKED` never permits Ask. This ADR does not
resolve the general delinquency policy.

### 3. AI commercial authority is separate from ordinary product access

One successful, citation-valid Ask AERA request consumes **one AI Action**, independent of provider
token count.

The monthly base-plan allowances are the accepted pricing values:

- Start: 2,000;
- Business: 10,000;
- Pro: 50,000.

These values must be persisted as part of the **versioned purchased offer**. The allowance for an
existing subscription is resolved from the same purchased `BASE_PLAN.planPriceId` already stored on
the subscription item. A later pricing/offer change must not silently alter the allowance of an
older purchased offer.

The legacy workspace `aiEnabled` flag is not billing authority and cannot independently grant Ask.

TrialGrant carries no selected plan or AI allowance. Therefore V2.3 initially grants **zero trial
AI Actions**. Trial Ask fails closed until a later explicit trial-AI commercial decision supersedes
this rule.

AI top-up packs and automatic top-up remain deferred. No automatic purchase/charge occurs in V2.3.

### 4. Usage reservation and idempotency

Every Ask mutation requires `x-aera-idempotency-key`.

A usage record is workspace/actor/request scoped and stores a deterministic SHA-256 request
fingerprint, never the raw question.

Usage lifecycle:

- `RESERVED` — one action atomically reserved before model invocation;
- `CONSUMED` — provider result passed structure + citation validation and the answer was accepted;
- `RELEASED` — provider/timeout/validation failure; the reservation no longer consumes allowance.

Before a new provider call the server locks/resolves the paid usage period and verifies:

```text
CONSUMED + RESERVED < purchased allowance
```

This prevents concurrent requests from overspending the workspace budget.

Exact idempotency behavior:

- `CONSUMED` + same fingerprint + unexpired result → return the original result, charge nothing;
- `CONSUMED` + same fingerprint + expired result → fail `ASK_REPLAY_EXPIRED`, charge nothing;
- same key + different fingerprint → fail `ASK_IDEMPOTENCY_CONFLICT`;
- `RESERVED` exact retry → fail `ASK_IN_PROGRESS` without a second provider call;
- `RELEASED` exact retry may reserve again and reattempt with the same key; at most one eventual
  successful action is consumed.

Provider token usage is stored only as cost/observability metadata. It does not change the customer
AI Action count.

### 5. Paid usage period

V2.3 Ask is available only when effective product access is `FULL` from an active paid subscription
period and the purchased base-plan offer has a positive AI allowance.

The AI budget period uses the durable subscription `currentPeriodStart/currentPeriodEnd`; it does not
invent a second calendar-month boundary.

Trial-only access therefore fails AI budget authority even though ordinary product access may be
`FULL` from TrialGrant.

### 6. Ask request-result retention

AERA does not create durable chat history in V2.3.

Raw question text is **never persisted**. Durable usage rows keep only its request fingerprint and
non-sensitive operational metadata.

For network/idempotency replay, a **validated public-safe structured Ask result** may be retained for
24 hours from successful completion. It contains only the same safe claims/citations/views that are
returned to the authorized client.

After 24 hours:

- the result is no longer readable/replayable;
- cleanup must scrub the stored result body;
- the usage/idempotency metadata row may remain for accounting/audit without raw prompt or response
  prose.

The 24-hour result cache is not a conversation transcript and is never used as model memory.

### 7. Model context is an allowlist, not a dump of workspace state

Initial V2.3 model context may contain only bounded provider-neutral public-safe facts:

- safe Evidence DTO facts built server-side for the requested period;
- Signal type/severity/trust/period and Evidence ids;
- optional Investigation-attached **server-generated Signal/Evidence snapshots**.

Initial model context must exclude:

- credentials, tokens and secrets;
- raw provider payloads and canonical records;
- payment-provider/customer/subscription identifiers that are not public product facts;
- customer free text or direct customer PII;
- Investigation title, summary, notes, conclusions and participant identities;
- unnecessary connection/account display names or other user-controlled text.

Human-authored Investigation text remains available to authorized AERA users, but it is not sent to
the external model in V2.3.

The user question itself is expected model input. Before provider submission AERA applies a small
server sanitization layer for obvious secrets/direct identifiers (for example emails, phone numbers,
bearer-like tokens and credential-shaped strings). Prompt text is never trusted as authorization.

### 8. Evidence retrieval remains deterministic and bounded

Ask does not retrieve raw records through an LLM tool. The server prepares a bounded safe evidence
bundle for the explicitly requested analytical period.

The bundle may include:

- current/comparison metric Evidence;
- Signal Evidence for that same analytical snapshot;
- bounded provider-neutral source/channel aggregates;
- Data Quality / conflict / connection-health Evidence after user-controlled display text is
  removed where unnecessary;
- optional immutable Evidence already attached to the requested Investigation.

Evidence ids remain server-generated/content-addressed. The model never invents or resolves an
Evidence id.

### 9. Structured answer and citation validation

Provider output is not accepted as free-form authoritative prose. The internal provider contract is
a strict structured object containing:

- `sufficiency`: `sufficient | partial | insufficient`;
- `claims[]`: short business statements, each with one or more Evidence ids;
- `warningCodes[]`: bounded server-known warning vocabulary;
- `recommendedViews[]`: bounded AERA view identifiers.

The server validates after generation:

1. every claim has at least one Evidence id;
2. every cited id exists in the exact authorized Evidence allowlist sent for this request;
3. duplicate/unknown/missing ids fail closed;
4. no provider-supplied id becomes authority merely because it has the right string shape;
5. `insufficient` may contain zero claims and is rendered with server-owned generic wording.

The public answer/citation DTO is constructed only from validated provider output. Any convenience
`answer` string is derived from validated claim statements; it is not an independent uncited model
field.

### 10. Provider boundary and initial OpenAI adapter policy

Core AI reasoning is provider-neutral behind a server-only adapter.

The initial production adapter may use OpenAI's Responses API subject to these requirements:

- model id is explicit server/deploy configuration; no silent moving alias is architectural truth;
- API key is a server secret and never reaches clients, logs or model context;
- stateless request; `store: false`;
- no `previous_response_id` / provider conversation state;
- tools disabled;
- strict JSON Schema structured output;
- provider business/API inputs and outputs must not be used for model training by default;
- provider content retention must be no more than 30 days; Zero Data Retention is preferred when
  the AERA account is eligible;
- 20-second provider timeout;
- no automatic provider retry in V2.3. A client retry goes through AERA idempotency/usage authority;
- provider failures are fail-closed and never return unvalidated partial prose.

A production adapter that cannot meet the retention/training/stateless requirements must not be
enabled merely because it implements the interface.

### 11. Observability and logging

Operational logs/traces may contain only:

- AERA request id;
- workspace/user internal ids;
- AI usage record id;
- provider/model identifier;
- Evidence item count/ids where needed for internal tracing;
- latency/status/token counts;
- validation/failure code.

Logs must not contain raw question text, full Evidence bodies, model response prose, secrets or
customer PII.

### 12. Failure behavior

Fail closed with provider-neutral errors for:

- missing AI budget authority;
- trial-only access;
- exhausted allowance;
- provider unavailable/timeout;
- malformed structured output;
- citation validation failure;
- missing/insufficient Evidence where a factual answer cannot be supported.

Insufficient Evidence is a valid product result, not permission to fabricate facts.

## Consequences

- Ask AERA cannot silently become free/unmetered inference behind ordinary product access.
- historical plan offers preserve their included AI allowance.
- exact retries do not double-charge and provider failures do not consume user actions.
- AERA does not create a hidden long-lived AI transcript.
- external model context stays much narrower than internal workspace data.
- model output cannot smuggle new Evidence ids or uncited business claims into the public response.
- trial users initially cannot use Ask AERA until a separate trial-AI allowance is explicitly
  approved.
- READ_ONLY AI inference stays blocked until an explicit delinquency policy supersedes this ADR.
- future top-ups, chat history, provider actions and AI write tools require separate architecture.

## Implementation sequence

1. Add `ai.ask` permission and typed Ask/AI-authority contracts.
2. Allocate the next migration only after reconciling live canonical `main` with stacked `0017`.
3. Persist versioned AI allowance on purchased plan-price offers plus workspace-period usage rows.
4. Implement atomic reserve/consume/release/idempotent replay authority.
5. Implement safe bounded Evidence context builder and question sanitizer.
6. Implement provider-neutral reasoning adapter + deterministic fake for tests.
7. Implement OpenAI Responses adapter only after provider-neutral tests pass.
8. Add protected `POST /workspaces/:workspaceId/ask`, typed client and regressions.
9. Keep provider actions/tool use out of V2.3.
