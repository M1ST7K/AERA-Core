# ADR-023 — External-system writes require a new, explicit confirmation for every action

Status: **Accepted as a mandatory security contract; execution gate not yet production-accepted**
Date: 2026-11-06
Owner: AERA-Core (single authoritative backend). Cross-platform consumers: AERA-Website, Aera-Mobile, AERA-Desktop — **independent** client repositories and their own PRs. This document does not authorize changing client code.

## Non-negotiable rule

**AERA may read connected business systems according to workspace authorization; AERA MUST NOT create, update, delete, send, post, assign or otherwise mutate any record in a third-party CRM/ERP/connected system without a separate fresh, authenticated human confirmation of that exact action.** The instruction "create a task", a message that includes "yes", provider OAuth write scope, an enabled automation, a payment plan, or a previous confirmation **does not grant approval**.

AERA replies with an explicit confirmation request as soon as a customer asks for an external change. No external side effects occur from that message. If AERA cannot produce a trusted prepared preview, it must say the action is not prepared and cannot execute it; it MUST NOT interpret an unbound "yes" as an approval.

## Two-phase server-authoritative protocol

1. **Prepare (read-only):** identify tenant/workspace, authenticated actor, provider connection, entity ID and operation; load current provider record and its ETag/version; validate write capability, RBAC, provider scopes and business rules. Display the provider name, target, exact field-level before/after (including recipients, prices, units, money, taxes), affected records, possible irreversible consequences and stale-data warnings. If entity/field is unresolved, ask a question rather than write.
2. **Store immutable proposal:** server generates cryptographically unpredictable proposal ID, canonical digest of *exact provider request* and precondition version, actor, tenant, connection, target, risk classification, creation/expiry (short TTL), and presentation evidence. Store in a durable workspace-isolated database. Never let an LLM/client choose the digest, actor, approval state or expiry.
3. **Explicit confirmation in a distinct authenticated interaction:** the same human actor confirms the *displayed proposal ID/digest* through a dedicated first-party confirmation UX/action (or a verified signed action on a supported messenger). No conversational string ("yes", "подтверждаю") by itself; no self-approval by the agent, automation, OAuth token or system bot. Any modified payload, target, permission or provider version voids the approval and requires a NEW preview and confirmation. High-risk/bulk/destructive actions can require elevated rights or stronger authentication; every target in a batch must be specifically listed and approved.
4. **Atomic consume before write:** the authoritative Core executor reloads a fresh proposal and confirmation with workspace/actor/connection/target/digest/version match, trusted user role/provider authorization, non-expired time, and atomically claims it ONCE (compare-and-swap, transaction unique constraint). Only the executor, not the LLM, may access provider mutation credentials and call the provider. Replay, cross-tenant, reused, revoked or expired approval MUST fail closed.
5. **Execute safely:** use provider-supported idempotency keys/preconditions. In network timeout/ambiguous outcome, mark `unknown`, reconcile by provider read before any retry; never blindly repeat a non-idempotent write. Record pre/post snapshots (redacted), user, provider IDs, authorization and audit event. Notify success only after provider acknowledgement and optional read-back; show explicit failure/unknown.
6. **Revocation:** disconnect, permission change, token revocation, session loss, workspace freeze or proposal expiry invalidates outstanding approval. Confirmation is not reusable on another CRM, tenant, action, or target.

## System boundaries

- **Core:** single policy, durable proposals, atomic consume and outbound adapters. The initial code predicate `apps/api/src/external-write-policy.ts` denies missing/mismatched/stale approvals; it is NOT by itself the durable execution service. No adapter is allowed to call external mutation until that service exists and has tests.
- **Ask AERA / Telegram / MAX / Website / MCP:** all read-only conversational surfaces must ask about the exact change and never dispatch from text. Public MCP currently registers only read tools; any future write tool must call the same Core executor and require an independent user-confirmed proposal. No confirmation handling in LLM prompt alone.
- **Website:** display preview/confirmation and failure/unknown as a separate Website issue/PR; BFF proxies authoritative Core state but cannot fabricate confirmation flags.
- **Mobile / Desktop:** separate repo implementation for native preview/confirmation; no borrowing Website state or writing through nested Desktop code. No client can bypass Core.
- **MoySklad:** initial read integration is read-only. OAuth/API tokens with broad permissions do not change this invariant.

## Required negative tests for every write adapter

- Raw one-turn command, direct HTTP POST without proposal, unbound yes, forged model text, impersonated actor/tenant, mismatched connection/target/digest/precondition, edited payload, expired/revoked scope, session loss, workspace freeze, same confirmation replay, concurrent double consume, duplicate webhook, batch partial failure, network timeout after accepted provider action, deletion/irreversible operation, and audit integrity.
- Recording an approval MUST NOT execute a mutation by itself; a separate authorized execution step must claim it.
- Only an accepted, exact-SHA backend release with closed TZ and live sandbox/client acceptance can enable external write actions.

## Current state (06.11.2026)

The existing AERA MCP and Ask AERA are read-only and contain no provider mutation tools. The policy/Ask AERA clarification and tests are under review in a Core-only branch; **the durable proposal DB, authenticated confirm UI, atomic claim, provider write adapter and live acceptance are NOT implemented**. This ADR sets a mandatory contract and MUST NOT be described as a shipped CRM-write feature.

Related work: Core #348 (write-actions), #368 (full MoySklad reads); Website #338 (confirmation UX).

## 06.11 — Durable one-time approval ledger implementation (Core #371)

`packages/db` now contains migration 0076 and `DrizzleExternalWriteApprovalStore` with tenant+actor-scoped immutable prepare, later authenticated confirm, exact payload hash/provider version comparison, PostgreSQL CAS claim-once, revoke and terminal/unknown outcomes; synthetic Postgres tests included. The store has **no public prepare/confirm/execute endpoints** and **no outbound CRM executor**. Only trusted future API adapters may prepare proposals after a verified read-only provider preview. Never expose arbitrary prepare or consent by natural-language text. Approval alone never sends data to CRM. This is infrastructure, **not** fulfillment of Core #348 or Website #338. Migration and tests are not live accepted. Release remains blocked.

### Pending preview wording

Ask AERA's `confirmation_required` kind is **not** evidence that a server proposal is prepared. Until a trusted Core provider adapter can resolve exact before/after values, the message MUST state that nothing is prepared and cannot yet be approved. Never start a conversational response with "Do you confirm?" or "Подтверждаете?" for a nonexistent proposal. The eventual separate confirmation UX may appear only after an immutable, actor/tenant-bound server proposal has actually been prepared and presented. Read-only chatbot replies cannot claim any CRM changes.


## 06.11 — Internal post-approval executor (Core-only, feature still OFF)

`apps/api/src/external-write-executor.ts` introduces a **non-routed** server-only
execution boundary. A trusted provider adapter must reconstruct the verified
request and exact precondition from the immutable provider preview. The canonical
SHA-256 covers actor, workspace, connection, provider, target, operation, relative
provider path, query, complete JSON request and expected version; changed bytes
invalidate the approval. Unsafe URLs, prototype-bearing/non-JSON payloads,
non-finite numbers and oversized requests are rejected before authority checks.

The executor loads an already separately approved proposal, rechecks expiry,
fresh session/workspace/RBAC/write-scope/provider-version via **trusted**
server authority, rechecks TTL **after the possibly slow provider read and immediately before CAS**, atomically consumes the proposal using the Postgres CAS
ledger, and ONLY THEN permits a single provider mutation call with a stable
proposal-based idempotency key. A timeout or failed ledger outcome write returns
`unknown` and must be manually reconciled; never blindly retry. Provider
adapters MUST implement host/route allowlists, ETag/If-Match where available,
safe provider read-back and audit. The executor itself is not registered in
API/Ask AERA/MCP and does **not** grant write access.

**Still missing before functionality/release:** trusted provider-specific
before/after preview and immutable request reconstruction, first-party
authenticated prepare/present and separate confirm endpoints/UX, scoped provider
mutation adapters (beginning with reviewed CRM task/assignee actions), audit/
reconciliation persistence, runnable tests, sandbox security/legal review and
closed Core #348. No Website/Desktop/Mobile changes in this Core-only PR.


## 06.11 — Trusted two-interaction proposal service (Core-only, NOT wired)

`apps/api/src/external-write-review.ts` is a separate, **non-routed** server
service that can ask a trusted provider adapter to resolve a current record,
wire request and bounded explicit field-level before/after diff. No browser/LLM
can submit `TrustedExternalWrite` directly. The service rejects selector
mismatches, unsafe requests, non-changes, irreversible/unsupported operations,
and stale/frozen/no-scope authorization **before** storing a SHA-256-bound,
five-minute immutable proposal through the 0076 ledger. It clones and freezes
the exact wire *before* awaited fresh authorization to prevent time-of-check
mutation. Its return value always states `executed:false`.

Only a later, separate authenticated first-party interaction may call the
internal `confirmReviewedExternalWrite` with exactly the displayed proposal
ID and digest for the same actor/workspace. Postgres CAS enforces different
later time, TTL and one-time confirmation; separate executor from #392 still
requires fresh scope/version and claim before outbound I/O. No public route,
provider adapter, chat/Telegram/MAX or MCP tool calls this service, and it
DOES NOT enable provider write traffic.

Still OPEN: first allowlisted provider-specific resolver and mutation adapter
with readback/audit/reconciliation; authenticated HTTP/BFF/native UX with
presented-proof and independent user confirmation; sandbox end-to-end
tests, legal/privacy/security signoff, closed Core #348 and accepted
single-repo release. Do not confuse synthetic fixtures with a live write.

## 2026-11-06 addendum: first provider adapters and first-party routes

`apps/api/src/crm-actions.ts` exposes the ledger to the signed-in website
session only (`requireUser` resolves a session; API keys, the public MCP
server and Ask AERA have no path to it):

- `POST /v1/workspaces/:id/crm-actions/preview` with `crm.write`: the
  gateway reads the deal and the responsible user from the CRM, builds the
  exact allowlisted request and records an immutable proposal. Nothing is
  sent to the CRM.
- `POST …/:proposalId/confirm` with the shown digest and the same action:
  the CRM is read again and must reproduce the same digest (a changed deal
  version blocks), then the proposal is confirmed, claimed once and exactly
  one provider request is sent. The CRM is read back afterwards. A 5xx,
  timeout or unreadable answer is `unknown` and is never retried.
- `POST …/:proposalId/reject`, `GET …/crm-actions` (journal from the audit
  log: provider, action kind, outcome, read-back, HTTP status, safe error
  code, created id; never task text, tokens or provider bodies) and
  `GET …/crm-actions/capabilities`.

Allowlisted actions: `create_task` (Bitrix24 `crm.activity.todo.add`,
amoCRM `POST /api/v4/tasks`) and `change_assignee` (Bitrix24
`crm.deal.update` ASSIGNED_BY_ID, amoCRM `PATCH /api/v4/leads/:id`). The
executor accepts POST for `update` because Bitrix24 is an RPC API; the
method stays part of the digest.

The routes are mounted but answer `503 CRM_ACTIONS_DISABLED` unless the
server runs with `AERA_CRM_WRITES_ENABLED=true`. Turning that on in
production is a separate step after the security and legal review and a
live sandbox test on a real Bitrix24/amoCRM account.
