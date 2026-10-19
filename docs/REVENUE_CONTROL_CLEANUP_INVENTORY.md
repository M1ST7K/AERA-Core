# Revenue Control cleanup inventory

Status: audit baseline captured from `main` at `28b5dd8d32ac495736ec38d69a4f00bfb9811b0b` on 2026-10-19. This inventory is intentionally conservative: historical migrations and production-readable payment history are never deleted as part of the first migration.

| File / symbol | Old responsibility | Current references / evidence | Decision | Reason | Replacement | Migration risk |
| --- | --- | --- | --- | --- | --- | --- |
| `packages/domain/src/onboarding.ts` / `TRIAL_DURATION_DAYS`, `TrialGrant.expiresAt` | Seven-day activation trial | Core effective-access resolver treats the immutable grant as product-access authority | REWORK | Approved free access is usage/value based, not a countdown | `FreeAccess` allowance with 15 authoritative Ask AERA interactions; retain legacy grant reads during compatibility window | High: existing production rows |
| `packages/domain/src/effective-access.ts` / `TRIAL_*` reasons | Free access gated by wall-clock expiry | Product routes can freeze after trial expiry | REWORK | Basic account/brief/billing must remain readable after free AI allowance is consumed | Paid access + free AI allowance as separate authorities; fail closed only for paid-only capabilities | High |
| `packages/db/migrations/0015_onboarding_trial_grant.sql` | Historical seven-day trial schema | Applied migration history | KEEP | Historical migrations are immutable | Additive migration only | Critical if edited; therefore do not edit |
| `packages/domain/src/billing.ts` / `PAYMENT_PROVIDERS=['YOOKASSA']` | YooKassa-only billing provider vocabulary | Billing rows, checkout attempts, webhook history | REWORK | Provider-neutral billing is required; historical provider must stay readable | `TBANK`, `CLOUDPAYMENTS`, `YOOKASSA` legacy provider codes | High |
| `apps/api/src/yookassa*.ts` | YooKassa adapter/config/runtime | API billing payment path | REWORK, then REMOVE runtime selection only after dependency proof | Do not destroy historical compatibility | Provider adapter boundary; legacy adapter retained until production dependency audit proves safe removal | High |
| `packages/domain/src/billing.ts` / RUB-only `PlanPrice`, checkout/payment currency | RUB-only commercial truth | Billing domain and persistence | REWORK | Global catalog requires explicit commercial currencies | `CommercialCatalog` with RUB/USD/GBP/EUR/AED | High |
| `CANONICAL_MONTHLY_PLAN_PRICES_RUB` | RU authoritative plan prices | Current approved RU prices | KEEP | 2990/6990/14990 remain approved | Same catalog, RU market entry | Low |
| `CANONICAL_MONTHLY_ADDON_PRICES_RUB.AI_REQUEST_PACK` + `AI_REQUEST_PACK_SIZE=500` | Public +500 / 349 RUB AI pack | Existing billing terms | REWORK | Long-term offer is not approved | Versioned/configurable pack catalog; public purchase disabled unless an approved active offer exists | Medium |
| `packages/insights/src/index.ts` | Deterministic insight rules | Revenue/conversion/source/data-quality rules | KEEP + EXTEND | Existing engine is product differentiator | Attention ranking/evidence projection on top | Low |
| `packages/metrics/src/analyze.ts` | Canonical metrics including verified/net revenue | Analytics/revenue projections | KEEP + PROMOTE | Must remain calculation authority | Revenue Control projection consumes it | Low |
| `packages/data-quality` + provenance/conflict logic | Data-quality diagnostics | Analytics and integration runtime | KEEP + PROMOTE | Required for Revenue Truth and confidence | Revenue Truth breakdown + attention warnings | Low |
| `packages/connector-presets/src/global.ts` HubSpot/Pipedrive presets | Provider-neutral REST/API presets | Integration catalog/runtime | KEEP + VERIFY | Do not duplicate connector architecture | Native OAuth UX only when actual OAuth runtime is proven | Medium |
| `packages/attribution` | Deterministic attribution foundation | Existing metrics/analytics | KEEP + EXTEND | Needed for funnel/value measurement | First/latest meaningful touch + workspace/payment lifecycle linkage | Medium |
| audit/provenance/webhook replay/entitlement history/security helpers | Operational and security history | Cross-cutting | KEEP | Explicitly protected by product spec | None | Critical if removed |

## Deletion gate

Before any later REMOVE decision: locate imports/references, verify runtime use, verify migrations/data, verify tests, verify API compatibility, then delete. A name such as `trial` or `yookassa` is not sufficient evidence for deletion.
