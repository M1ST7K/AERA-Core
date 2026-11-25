# ADR-025 — Ask agent: tools, blocks, pending actions

Status: **Accepted for steps 0–4 (read-only agent behind `AERA_ASK_AGENT`, default OFF)**
Date: 2026-11-19
Owner: AERA-Core. Related: [ADR-023](ADR-023-external-write-explicit-confirmation.md),
[ADR-024](ADR-024-ask-aera-permissioned-tool-runtime.md), [ADR-022](ADR-022-counterparty-names.md).

## Context

Ask AERA answers through a cascade of regex detectors and, for everything else, one model call
over a fixed 30-day fact dump with a fixed answer template. Answers are plain text, look alike,
miss most of the cabinet (tasks, deals beyond the top lists) and cannot be derived («кто вырос
сильнее») because the model may not compute and has no tools.

## Decision

1. **Typed answer blocks.** `AskAeraResponseDto` gains additive `blocks?: AskBlockDto[]` and
   `followUps?: string[]` (≤4). `answer` stays the plain-text fallback for Telegram, MAX, MCP and
   older clients. Block types in this phase: `text`, `metric`, `chart`, `table`, `comparison`,
   `caveats`. Every number in a block is computed by Core; unknown is `null` and renders as «—»;
   expected and paid money never share a block (money columns carry their `revenueType`). Pins
   («На Главную») reference Home metric widgets only (`a.<metric>` with a Home period).
   Deterministic Core answers (metric, bound metric, revenue investigation, record counts) emit
   blocks now, without a flag.
2. **Tools are existing routes.** `apps/api/src/ask-agent/registry.ts` lists read tools for money,
   deals and tasks. Each tool names the GET route it wraps, a strict zod input schema (unknown keys
   rejected), row limits, a timeout and two projections: the full one for the cabinet blocks and a
   reduced one for the model. The loopback executor calls the route **in-process with the asker's
   own bearer**, so the route's session, membership, permission, record-scope (permission sets),
   entitlement and validation checks apply unchanged. `requires` must equal the route's own gate:
   a parity test withdraws each permission in turn and compares the route's 403 with the registry.
   Each call is audited as `ASK_AERA` / `ask_aera_tool` with tool, state, rows and truncation only.
3. **Agent pipeline** (`ask-agent/agent.ts`, `compose.ts`): deterministic router (a fast model only
   when it cannot classify), planner in JSON mode (≤4 calls, filtered to tools the role may call,
   invalid calls dropped, deterministic plan as fallback), composer in JSON mode. The model never
   prints a number: it references facts as `{{fN}}` and Core fills formatted values. A validator
   rejects unknown facts or blocks, bare digits not present in the question, stock openers,
   repeated openings within the session and any provider disclosure; one regeneration, then the
   deterministic composer. Core appends `caveats`; the model cannot drop them. The fixed answer
   template of the free-form prompt is not used by the agent; only the identity rules are shared.
4. **Scope and precedence.** Write requests, unbound confirmations, identity questions, archive
   scope, field/REST reads, bound insight/metric context, files, product/stock questions and
   «почему» (revenue investigation) keep their current paths, which run first. The agent declines
   (returns null → current path) for domains this phase has no tools for and for any write intent.
   With the flag off, Ask behaves exactly as before apart from the additive blocks.
5. **Model data and credits** (owner decisions 2026-11-19). The model sees names and amounts;
   email, phone and notes are masked (default `mask`; the «Что видит ИИ» setting is a later step).
   Members get record data within their own record access through the routes' record scope; the
   ADR-024 `integrations.read` requirement does not apply to tool results. One question costs one
   credit regardless of steps, charged once after a model-written answer; an answer composed only
   from Core facts is free, and with no credits left the agent answers without the model.

## Step 5 (2026-11-25): all read domains

Read tools now also cover chats (`inbox.list`, titles only, never message texts), calendar,
service desk (`service.tickets` with masked subjects, `service.sla`), leads, overdue invoices
(`reminders.list`; balances are customer debt, not revenue), reports, sources (integrations.read),
marketing channels (paid revenue by channel from the analytics explorer breakdown),
`payments.top` (largest single payments, not per-client totals), `sales.forecast` (expected
money only) and `sales.plans`. Entity lists use an additive `records` block with cabinet links.
A period longer than the plan's history is retried once at 90 days with a caveat. The eval set
covers cases 1–35; write requests, the media plan, broadcasts, «what happened» digests and
identity questions still decline to the current Ask path.

## Pending actions (not implemented in this phase)

Writes will be proposals stored in `ask_pending_actions` with a server-normalised argument hash,
an atomic claim on confirm, and execution through the same route with an `askOrigin` binding set
in-process (never a header). T1 internal writes 30 min TTL; T2 writes to clients ≤20 recipients
with the exact text, 10 min TTL; broadcasts only as drafts; T3 external writes follow ADR-023.
A text «да» never confirms. Until then the agent has no write tool.

## Consequences

- One source of truth for authorization: drift between Ask and the cabinet is caught by the parity
  test, and a route change automatically applies to Ask.
- Loopback requests go through the API middleware; a quick-access device proof bound to the
  original path fails closed and the current Ask path answers.
- `pnpm --filter @aera/api test:ask-eval` runs the eval set with a mocked model in CI.
