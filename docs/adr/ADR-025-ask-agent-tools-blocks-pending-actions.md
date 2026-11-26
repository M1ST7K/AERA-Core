# ADR-025 — Ask agent: tools, blocks, pending actions

Status: **Accepted for steps 0–7 (agent behind `AERA_ASK_AGENT`, default OFF)**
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

## Step 6 (2026-11-25): blocks in history, pins

`ask_aera_messages.blocks` (migration 0129) keeps an assistant turn's blocks; the history route
returns them, so the cabinet renders the same cards after a reload. Action cards in history are
re-read from the pending-action store and show their live state. Charts pin a line widget;
metric breakdown tables pin a table widget with the same split (`by`).

## Step 7 (2026-11-25): pending actions for internal writes

Writes are proposals in `ask_pending_actions` (migration 0129): server-normalised arguments,
a sha256 argument hash, a 30-minute expiry. In this phase four internal T1 writes exist: create
a task, create a reminder (a task with a reminder at its due time), move a deal stage (expected
version kept from the scoped read), add a note to a deal. Requests naming an outside system,
messages to clients, broadcasts, deletions and bulk changes are never proposed.

- The card «Сделать?» offers Да / Изменить / Нет. «Да» sends the card's argument hash;
  `POST /ask-aera/actions/:id/confirm` re-checks session, role and product access, then claims
  the proposal atomically (`UPDATE … WHERE status = 'proposed' AND actor, session and hash
match AND not expired RETURNING`). Only then the existing route runs in-process as the same
  person with idempotency key `ask_<id>` and the in-process `askOrigin` binding (never a
  header or body), which records the change as AI-proposed and user-confirmed.
- Outcomes: confirmed; failed (permission lost, version conflict, not found, invalid); unknown
  on a timeout or 5xx (never retried blindly). Revise supersedes the card and creates a new
  proposal with a new hash; reject closes it. A typed «да» never confirms.
- Audit: `ask_aera_action_proposed|confirmed|rejected|failed`, origin `ask_aera`, tool, risk,
  proposal id; the executing route writes its own entry as well.
- Negative tests per ADR-023: replay, double confirm, another user, other arguments, another
  session, expiry, lost permission, stale version, outside-system and client requests.

## Step 8 (2026-11-25, owner-approved): writes to clients

T2 tools reach clients only from a confirmed card: `inbox.reply` (a message into existing
conversations on a connected channel) and `reminders.send` (payment reminder e-mails for
overdue invoices). A broadcast is only ever a draft (`broadcast.draft`, POST /broadcasts);
Ask never calls /start and refuses «запусти рассылку».

- The card lists every resolved recipient and the exact text (and subject); the text is part of
  the hashed arguments, so an edit is a new card and the old one cannot send.
- At most 20 recipients per confirmation; more is refused before a card exists. T2 cards expire
  after 10 minutes.
- Record scope per recipient (loadAccessActor + recordListFilter on each chat's client, the same
  rule as GET /crm/contacts) at proposal and again at confirm; chats without a client record
  and invoice reminders need access to all clients.
- Confirm sends one request per recipient through the existing send route with idempotency key
  `ask_<id>_<n>`; a refused recipient is counted, a lost permission stops, a timeout or 5xx is
  recorded as `unknown` and never retried. Audit carries the counts.
- Known gap: the native chat send route has no idempotency of its own; the single atomic claim
  is what prevents a second send.

External-system writes (T3) still go through ADR-023's own flow.

## Step 10 (2026-11-26): «AERA заметила»

`GET /ask-aera/noticed` runs deterministic detectors (no model, no credit) over five loopback
reads as the person: paid revenue 7 vs 7 days (±20 % drop / +25 % growth), stalled deals, overdue
invoices (client debt, never revenue; mixed currencies give «—»), chats awaiting a reply and
overdue tasks. At most five findings, one per kind, by severity. Off with the agent flag.

The daily digest is a Telegram extra-alert source, per person and off by default (workspace
document `ask_noticed_digest`). It is read without the person's session from whole-workspace
data, so only owner and admin can turn it on; a manager sees the scoped feed on Home. One key
per local day, 9:00–21:00, after the bot's alerts. MAX has no extra-alert source yet.

## Consequences

- One source of truth for authorization: drift between Ask and the cabinet is caught by the parity
  test, and a route change automatically applies to Ask.
- Loopback requests go through the API middleware; a quick-access device proof bound to the
  original path fails closed and the current Ask path answers.
- `pnpm --filter @aera/api test:ask-eval` runs the eval set with a mocked model in CI.
