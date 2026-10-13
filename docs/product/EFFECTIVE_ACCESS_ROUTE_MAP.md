# Effective access route map

Status: Stage 3B4 + Team-read working contract (2026-10-13).

This document maps the existing API surface to the server-owned effective-access authority introduced in Stage 3A. It is deliberately separate from RBAC, tenant membership and capability quotas: all of those checks remain independently required.

## Access classes

- **Always/recovery** — commercial access must not block the route. Authentication, tenant authority and the route's existing RBAC still apply where relevant.
- **Product read** — allow `FULL` and future `READ_ONLY`; deny `BLOCKED`.
- **Product write** — allow `FULL`; deny `READ_ONLY` and `BLOCKED`.
- **Integration onboarding/read** — allow product-read access after activation, but also allow while the workspace onboarding stage is not `activated` so setup can complete.
- **Integration onboarding/write** — allow `FULL` after activation, but also allow while onboarding is not `activated` so the first qualifying integration can sync and create the immutable TrialGrant.
- **External ingestion suspension** — transport security/validation stays authoritative. Pre-activation and `FULL` may process. Activated write-blocked workspaces must eventually be durably quarantined rather than canonically mutated or silently dropped; runtime enforcement remains deferred until ADR-019 durable-capture/retention prerequisites exist.

`PAST_DUE` and `GRACE_PERIOD` remain `BLOCKED / POLICY_UNRESOLVED`; this map does not invent a delinquency or READ_ONLY policy.

## Route map

| Surface | Existing route(s) | Class | Stage 3B handling |
| --- | --- | --- | --- |
| Health / synthetic fixture | `GET /health`, `GET /self-test/orders` | Always/recovery | Never commercial-gated |
| Authentication | `/auth/*` | Always/recovery | Never commercial-gated |
| Session/account shell | `GET /bootstrap`, `GET /me`, `DELETE /me` | Always/recovery | Must remain reachable while product access is blocked |
| Workspace creation/profile | `POST /workspaces`, `PATCH /workspaces/:workspaceId` | Always/recovery | Required for setup/account recovery; existing RBAC remains authoritative |
| Team roster read | `GET /workspaces/:workspaceId/team` | Always/recovery | Team-read slice: account/workspace access metadata only; require active membership → `members.read` → active workspace and do not read commercial authority. Team writes remain deferred/unclassified. |
| Effective-access projection | `GET /workspaces/:workspaceId/entitlements` | Always/recovery | This is the authority clients use to render access state; never guard it with itself |
| Billing/payment recovery | checkout, cancel, resume, YooKassa webhook | Always/recovery | A blocked workspace must still be able to pay/recover/manage cancellation |
| Integration catalog | `GET /connector-presets`, `GET /oauth/providers` | Always/recovery | Non-tenant catalog/config discovery; authenticated where already required |
| Dashboard layout | overview layout GET/PUT | Always/recovery | Personalization metadata, not business product data; existing RBAC remains |
| Analytics | dashboard, funnel, sources analytics, revenue, insights, data-quality | Product read | Stage 3B1: enforce `FULL` or future `READ_ONLY` after tenant/RBAC checks |
| Connection list/detail | connections GET + connection detail GET | Integration onboarding/read | Stage 3B2: needed during first setup; after activation obey product-read mode |
| Manual sync | connection sync POST | Integration onboarding/write | Stage 3B2: may finish first activation; after activation require `FULL` |
| REST probe/activation | REST test/sample/validate/create | Integration onboarding/write | Stage 3B2: remain usable before TrialGrant exists; after activation require `FULL` |
| amoCRM probe/activation | amoCRM test/create | Integration onboarding/write | Stage 3B2: same activation rule |
| Preset activation | preset source create | Integration onboarding/write | Stage 3B2: same activation rule |
| OAuth connect | OAuth start + completion | Integration onboarding/write | Stage 3B2: completion re-checks live tenant authority and product-write access before nonce consumption/provider exchange |
| Existing connection management | credentials/config/recover/delete/mapping preview/update | Integration onboarding/write | Stage 3B2: repair/mapping stays reachable pre-activation; after activation require product writes |
| Provider webhooks | `/webhooks/:workspaceId/:connectionId` | External ingestion suspension | Stage 3B3a / ADR-019: keep current runtime behavior until durable raw-payload capture + retention/capacity policy exist; then PROCESS pre-activation/FULL and QUARANTINE activated write-blocked delivery after signature validation |
| Public tracking intake | `/tracking/collect` | External ingestion suspension | Stage 3B3a / ADR-019: keep site-key/origin/rate limits first; enable quarantine only after durable capture prerequisites exist; never report accepted for memory-only/lost payloads |
| Telegram account/recovery shell | Mini App shell/link/workspace/language/preferences/support/admin/recovery command families | Always/recovery | Stage 3B4: remain usable while product access is blocked; Telegram identity and current tenant/RBAC authority still apply where relevant |
| Telegram Mini App protected state | `GET /telegram/api/state` dashboard portion | Product read | Stage 3B4: mixed endpoint keeps account/workspace/preferences/tickets shell, but redacts protected dashboard data when product read is blocked/unavailable |
| Telegram protected bot reads | summary/changes/business questions + summary/insights/sources callbacks | Product read | Stage 3B4: Telegram webhook secret + live tenant/RBAC resolve first; blocked reads receive only a generic localized unavailable response |
| Telegram manual sync | `POST /telegram/api/sync/:connectionId` | Integration onboarding/write | Stage 3B4: existing `integrations.manage` RBAC first, then Stage 3B2 onboarding-aware product-write authority before enqueue |
| Telegram scheduled digest/alerts | notification scheduler | Product read | Stage 3B4: re-check active membership + `analytics.read` + active workspace + product read before any analysis or send |

## Ordering invariant

For workspace-scoped user routes, the server must continue to resolve authority in this order:

1. valid authenticated session;
2. active membership in the requested workspace;
3. existing RBAC permission;
4. active workspace;
5. effective commercial access when the route class requires it.

Commercial state must never be read before tenant authorization, so a foreign workspace cannot be used to probe subscription or trial state.

For external ingestion, existing sender/site authentication, validation and abuse controls execute before commercial disposition. External senders must not become a subscription-state oracle. A success acknowledgement after commercial suspension is allowed only after the minimized raw payload is durably captured according to ADR-019.

For Telegram, Telegram transport identity is resolved first (`initData` or webhook secret), then current AERA membership/workspace and route RBAC, and only then commercial authority. A stale Telegram link is never authorization. Recovery command families do not read commercial state. Protected callbacks are acknowledged by exactly one owner: legacy handlers when allowed, the commercial guard only when it intentionally blocks legacy handling.

## Stage slices

- **Stage 3B1:** six analytics/product-data reads.
- **Stage 3B2:** onboarding-aware integration reads/writes plus OAuth completion ordering.
- **Stage 3B3a:** external-ingestion policy contract only; no webhook/tracking runtime enforcement.
- **Stage 3B3b:** vendor-neutral raw-payload storage boundary + contract tests; production quarantine still requires a durable encrypted provider, retention/capacity policy and replay semantics before enforcement.
- **Stage 3B4:** Telegram tenant fence, scheduled product-read boundary, mixed interactive product-read guard and onboarding-aware manual sync.
- **Team read projection:** workspace roster metadata only; Always/recovery behind existing `members.read` RBAC. Team mutations remain a later explicit policy slice.

## Acceptance invariants

- `FULL` can read protected analytics and use activated integration writes.
- Future `READ_ONLY` can read protected analytics but does not imply integration/external writes.
- `BLOCKED` cannot read protected analytics or mutate activated integration state.
- `BLOCKED / POLICY_UNRESOLVED` stays blocked; no implicit grace policy is introduced.
- Pre-activation integration work can still reach the first qualifying activation/TrialGrant transition.
- Bootstrap, entitlements, billing recovery and authorized Team roster metadata remain reachable while product access is blocked.
- Team roster read never reads commercial authority and never bypasses active membership, `members.read` or active-workspace authority.
- Team write/invite commercial behavior remains undefined until its explicit policy slice; the Team-read classification must not be generalized to writes.
- RBAC/tenant failures happen before commercial authority reads on user-session routes.
- Missing commercial readers in production fail closed rather than silently granting access.
- External ingestion does not gain a commercial guard until valid delivery can be durably captured without canonical mutation.
- AERA never acknowledges a quarantined event as accepted before durable capture succeeds.
- Telegram recovery/account/support surfaces remain usable while product reads are blocked.
- Telegram scheduled notifications never deliver protected workspace data after membership/workspace authority is lost or product read is blocked.
- Telegram protected interactive reads do not expose billing state and do not execute protected analytics while blocked.
- Telegram manual sync cannot bypass `integrations.manage` or onboarding-aware product-write authority.
