# Effective access route map

Status: Stage 3B working contract (2026-10-12).

This document maps the existing API surface to the server-owned effective-access authority introduced in Stage 3A. It is deliberately separate from RBAC, tenant membership and capability quotas: all of those checks remain independently required.

## Access classes

- **Always/recovery** — commercial access must not block the route. Authentication, tenant authority and the route's existing RBAC still apply where relevant.
- **Product read** — allow `FULL` and future `READ_ONLY`; deny `BLOCKED`.
- **Product write** — allow `FULL`; deny `READ_ONLY` and `BLOCKED`.
- **Integration onboarding/read** — allow product-read access after activation, but also allow while the workspace onboarding stage is not `activated` so setup can complete.
- **Integration onboarding/write** — allow `FULL` after activation, but also allow while onboarding is not `activated` so the first qualifying integration can sync and create the immutable TrialGrant.
- **Deferred external ingestion** — no Stage 3B user-session guard is added until suspension/provider-delivery semantics are explicitly defined.

`PAST_DUE` and `GRACE_PERIOD` remain `BLOCKED / POLICY_UNRESOLVED`; this map does not invent a delinquency or READ_ONLY policy.

## Route map

| Surface                        | Existing route(s)                                                     | Class                        | Stage 3B handling                                                                                              |
| ------------------------------ | --------------------------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Health / synthetic fixture     | `GET /health`, `GET /self-test/orders`                                | Always/recovery              | Never commercial-gated                                                                                         |
| Authentication                 | `/auth/*`                                                             | Always/recovery              | Never commercial-gated                                                                                         |
| Session/account shell          | `GET /bootstrap`, `GET /me`, `DELETE /me`                             | Always/recovery              | Must remain reachable while product access is blocked                                                          |
| Workspace creation/profile     | `POST /workspaces`, `PATCH /workspaces/:workspaceId`                  | Always/recovery              | Required for setup/account recovery; existing RBAC remains authoritative                                       |
| Effective-access projection    | `GET /workspaces/:workspaceId/entitlements`                           | Always/recovery              | This is the authority clients use to render access state; never guard it with itself                           |
| Billing/payment recovery       | checkout, cancel, resume, YooKassa webhook                            | Always/recovery              | A blocked workspace must still be able to pay/recover/manage cancellation                                      |
| Integration catalog            | `GET /connector-presets`, `GET /oauth/providers`                      | Always/recovery              | Non-tenant catalog/config discovery; authenticated where already required                                      |
| Dashboard layout               | overview layout GET/PUT                                               | Always/recovery              | Personalization metadata, not business product data; existing RBAC remains                                     |
| Analytics                      | dashboard, funnel, sources analytics, revenue, insights, data-quality | Product read                 | Stage 3B1: enforce `FULL` or future `READ_ONLY` after tenant/RBAC checks                                       |
| Connection list/detail         | connections GET + connection detail GET                               | Integration onboarding/read  | Needed during first setup; after activation obey product-read mode                                             |
| Manual sync                    | connection sync POST                                                  | Integration onboarding/write | May be needed to finish a failed first activation; after activation require `FULL`                             |
| REST probe/activation          | REST test/sample/validate/create                                      | Integration onboarding/write | Must remain usable before TrialGrant exists; after activation require `FULL`                                   |
| amoCRM probe/activation        | amoCRM test/create                                                    | Integration onboarding/write | Same activation rule                                                                                           |
| Preset activation              | preset source create                                                  | Integration onboarding/write | Same activation rule                                                                                           |
| OAuth connect                  | OAuth start + completion                                              | Integration onboarding/write | Completion must re-check live tenant authority; commercial rule follows workspace onboarding state             |
| Existing connection management | credentials/config/recover/delete/mapping preview/update              | Integration onboarding/write | Repair/mapping can trigger initial/recovery sync; do not deadlock pre-activation onboarding                    |
| Provider webhooks              | `/webhooks/:workspaceId/:connectionId`                                | Deferred external ingestion  | Provider-authenticated, not session-authenticated; suspension semantics are a separate slice                   |
| Public tracking intake         | `/tracking/collect`                                                   | Deferred external ingestion  | Site-key/origin/rate-limit authority remains; commercial suspension semantics are separate                     |
| Telegram operational surfaces  | Telegram routes                                                       | Deferred audit               | Must be classified separately before enforcement because bot flows can combine read, sync and recovery actions |

## Ordering invariant

For workspace-scoped user routes, the server must continue to resolve authority in this order:

1. valid authenticated session;
2. active membership in the requested workspace;
3. existing RBAC permission;
4. active workspace;
5. effective commercial access when the route class requires it.

Commercial state must never be read before tenant authorization, so a foreign workspace cannot be used to probe subscription or trial state.

## Stage 3B1 scope

The first runtime guard slice intentionally touches only the six analytics/product-data read endpoints. This has no dependency on first-integration activation and therefore cannot block TrialGrant creation. Integration-aware guards are the next slice after Stage 3B1 is gated.

## Acceptance invariants

- `FULL` can read protected analytics.
- Future `READ_ONLY` can read protected analytics.
- `BLOCKED` cannot read protected analytics.
- `BLOCKED / POLICY_UNRESOLVED` stays blocked; no implicit grace policy is introduced.
- Bootstrap, entitlements and billing recovery remain reachable while analytics is blocked.
- RBAC/tenant failures happen before commercial authority reads.
- Missing commercial readers in production fail closed rather than silently granting access.
