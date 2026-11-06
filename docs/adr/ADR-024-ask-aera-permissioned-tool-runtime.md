# ADR-024 — ASK AERA: permissioned universal data and action runtime

Status: **Proposed (owner product direction accepted; no implementation/release approval)**
Date: 2026-11-06
Authority: AERA-Core, shared backend on VPS. Related issue: [Core #402](https://github.com/M1ST7K/AERA-Core/issues/402).

## Decision

ASK AERA must be able to answer and help with **every supported data type and operation available to the active user through their connected services**, instead of a fixed list of revenue KPIs. The capability set is dynamic, workspace-, actor-, provider-, entity-, field-, purpose-, and time-scoped. We will not interpret provider OAuth scopes, an owner archive consent, or a model prompt as universal authority to disclose, store, or modify everything.

The Core backend—not an LLM or any client—authorizes, executes, verifies, and audits typed operations. Each question becomes an evidence-driven **bounded read plan** or a **prepared action requiring human confirmation**. Unsupported/denied/partial/stale coverage is a first-class truthful result.

## Current gap, recorded in code

- Connector capabilities (ADR-006) enumerate broad source kinds but are **not** per-token/per-field evidence. A healthy connection does not prove read access to every entity, a complete backfill, or eligibility to send records to a model.
- `openQuestionFacts()` currently reads canonical metrics, signals, `repo.listRecords()` and decisions. The owner-authorized MoySklad encrypted archive is a **different data plane**, not automatically materialized in Ask. Orders and retail documents lack complete item-position relations, so Ask cannot prove a top-selling product. Core #401 and #368 are prerequisites.
- Existing Core external write checks (ADR-023) require exact immutable proposal, a separate authenticated human action, fresh actor/scope/version checks and CAS claim. They are not a general-purpose execution permission.

## Security and authorization invariant

For each tool invocation, an authoritative Core service MUST verify:

`effective access = live actor session + workspace/tenant + object/field RBAC ∩ provider scope ∩ endpoint capability ∩ purpose-specific user consent ∩ data-protection constraints ∩ feature/entitlement gates`

The `+` combines identity and workspace context, not elevated permissions; all `∩` checks must pass. This decision **must never** rely on client-provided permission flags, an LLM response, cached role labels, another member's consent, or the mere presence of a provider token. Read, store, use in AI reasoning, disclose to an external model, export and write are **distinct** purposes; opt-in for one does not confer the others.

If an operation is illegal, unimplemented, unsupported, expired, revoked or unverified, **fail closed** with an actionable reason. A server error, provider 403/429, or missing data must not be represented as a verified zero or a complete source.

## Architecture

1. **Source capability inventory.** Provider adapters register stable, allowlisted resource/entity/field/operation identifiers and supported read/search/aggregate/prepare/write semantics. Live provider role and scope checks produce evidence with timestamps and source provenance. Unknown scopes remain unknown; never probe by issuing writes.
2. **Coverage catalog.** For each workspace+connection+resource: `supported | unsupported | permission_denied | unknown` and independent `not_started | partial | synced_unverified | reconciled` progress, `lastAttempt/lastSuccess`, provider count, ingested count, lag, cursor, redaction and gaps. The catalog is not a blanket permission grant. Exact 100% requires proven snapshot/reconciliation; a single `GET` or count match is not proof.
3. **Typed planner.** Natural-language intent maps to server-owned tool names and bounded validated arguments, not SQL text, URLs, webhook destinations, or arbitrary provider request bodies. All tools use actor-bound live authorization and transaction-safe tenant filters. Enforce pagination, cost quotas, rate limits, timeout, cancellation, audit and resource-specific field minimization. Provider content is untrusted prompt-injection data.
4. **Read execution.** Reuse canonical verified metrics for finances. For data beyond canonical mappings, use narrowly scoped read projections and approved on-demand provider reads, not unrestricted export of encrypted archives to the LLM. Normalize identities, timezones/currencies, quantities/returns, changes/deletions, and preserve links to source rows. Cross-source joins require explicit identity evidence and collision handling.
5. **Answer composer.** Respond with concrete values plus source, range, timestamp, authorized scope, coverage/trust and limitations; distinguish units sold, gross sales, paid net revenue and estimated pipeline. Unavailable capabilities must identify the exact missing source/permission/sync step. Never say "connect MoySklad" when it is healthy but line items are missing.
6. **Action protocol.** Read/aggregation need no external write. Write-like operations (CRM/ERP changes, messages, document generation that sends externally, assigning users, billing/payment, deletion, bulk changes) are only **prepared** in ASK. A server-bound immutable preview of exact fields/recipients/amounts/targets and provider version must be presented; a **different authenticated user interaction** confirms that specific proposal. Enforce ADR-023 actor/workspace/connection/digest/ETag/TTL/fresh scope/one-time CAS, provider readback, audit and ambiguous-outcome handling. No chat "да", API key scope, background agent or MCP prompt is approval. High-risk operations may require stronger authentication.
7. **Privacy and legal.** Disclose only approved, minimized facts to the selected reasoning engine when there is an independent lawful purpose/processing agreement and live owner/actor authorization. Sensitive employee, health, salary, communications, attachments and personal-data subjects require special field-level and purpose controls. Respect residency, retention, deletion, subprocessor and model-training constraints. Revocation propagates to planner, storage and all outstanding prepared actions.
8. **Delivery surfaces.** Core publishes a versioned, platform-neutral contract (capabilities/coverage/verified answers/proposals/approval state). Website, Desktop and Mobile implement their own experiences in **separate repositories/PRs** after scoped approval; Telegram/MAX/MCP share Core checks but never silently receive scopes meant for an owner's web session. Do not migrate UI code between platforms.

## Example: "What is my top-selling product?"

- Confirm actor has rights to product names **and** sales/returns quantity and date ranges for this workspace and connection.
- Reconcile product/variant references with order/retail document positions, including nested pages, cancellations and returns. If some resources are unavailable, show `partial` with source-level reasons; never guess top-1.
- Offer clearly defined **units sold** and **verified net sales** rankings, which are not equivalent. Dedupe order/payment/retail signals; never reclassify stock movement as paid sales.
- Return a source-bound aggregate and a permission-checked drilldown, not personal data or raw documents in the language-model prompt.
- Owner consent to an encrypted archive merely authorizes the separate archive plane; until projected and legally approved for Ask, do **not** use it as invisible hidden context.

## Incremental delivery and release gates

- **Phase 0:** source / actor / field / purpose authorization map, tool protocol and accurate capability/coverage response. Fail-closed tests for nonexistent, revoked, stale, cross-tenant and denied grants.
- **Phase 1:** bounded read tools for all supported canonical resources; on-demand consented source projections; per-collection permission evidence, freshness, pagination, normalization and "unknown" states. Core #401 fixes the witnessed MoySklad product question.
- **Phase 2:** full provider-specific catalogs and safe joins, history/line positions/deletions, self-serve source coverage UI in separate clients. Core #368 for MoySklad, other provider tasks independently.
- **Phase 3:** provider-specific prepared actions using ADR-023 with human approval and audit. No write adapter turned on without accepted sandbox and signed release.
- **Phase 4:** exhaustive regression matrix: owner/admin/member, multiple tenants, different scopes per provider, frozen/disconnected connections, partial 403/429, model prompt injection, PII redaction, 10k+ history, >100 positions, duplicates/returns, replayed approval, financial non-regression and revocation.
- Deployment requires real exact-SHA tests/migration/role/privacy acceptance, tested rollback, clean main and a **closed Core-specific release TZ**; do not rely on GitHub Actions for this project's gate. No production flags are enabled by this ADR.

## Non-goals

No superuser permission for Ask, no blanket "collect and forward all fields" behavior, no unbounded provider scanning per prompt, no credential export, no autonomous external mutation, no bypass of 403/consent/legal requirements, and no claim that an unsupported provider API is readable because a token exists.

Related: ADR-006, ADR-011, ADR-023; Core #402 (epic), #401 (product sales), #368 (MoySklad coverage); Website legal #81 and future platform-specific UX tickets.