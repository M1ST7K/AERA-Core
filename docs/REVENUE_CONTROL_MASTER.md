# AERA Revenue Control — master architecture

## Product definition

AERA is the AI control room for revenue. The customer loop is **CONNECT → VERIFY → FIRST REVENUE BRIEF → WATCH → EXPLAIN → ACT → LEARN**. Ask AERA is a follow-up surface, not the primary value surface.

## Authority boundaries

Core owns canonical records, metrics, insight rules, data quality, source provenance, entitlements, AI usage, commercial catalog, billing/provider state and persisted product feedback. Website is a BFF/UI consumer and must not calculate business truth or maintain an independent commercial catalog.

Revenue semantics remain explicit: `expected_revenue`, `committed_revenue`, `verified_paid_revenue`, `refunded_revenue`, and `net_verified_revenue` are distinct. Missing values are unavailable, never synthetic zeroes.

## Revenue Control projection

A workspace projection should aggregate existing authoritative calculations into a small typed contract rather than duplicate them. It contains:

- `firstBrief`: lifecycle `NOT_READY | SYNCING | READY | VIEWED`, `eligibleAt`, `generatedAt`, `firstViewedAt`, confirmed snapshot metrics, findings, recommended safe actions.
- `attention`: deterministic insights and data-health warnings ranked by severity, business impact when provable, trust, freshness and actionability.
- `revenueTruth`: explainable 0–100 score plus factor breakdown for freshness, mapping, payment matching, attribution coverage, critical data-quality issues, currency consistency and source health. Missing factors are shown as unavailable and are not silently treated as healthy.
- `evidence`: authoritative metric/current/comparison/delta/period/sources/trust/freshness/coverage/calculation-version/issues/limitations projection.
- `freeAccess`: authoritative Ask AERA allowance (`limit=15`, `used`, `remaining`, `exhausted`).
- `revenue`: explicit expected/committed/verified/refunded/net values and availability.

The brief is derived from current analytics/insights wherever possible. Persist only lifecycle/audit/delivery/activation state, not duplicate metric snapshots unless audit requirements make a snapshot necessary.

## Free access

The customer-facing seven-day countdown is retired. New workspaces receive one usage-based free allowance after the first valid business-source activation. The account, generated brief, data-health information and billing remain readable after allowance exhaustion. Ask AERA consumes authoritative Core metering. Historical trial rows remain readable during migration; historical migrations are never rewritten.

## Insight learning

Persist a stable insight fingerprint/group identity with `OPEN | RESOLVED | DISMISSED` and optional `USEFUL | NOT_USEFUL`, scoped to workspace and actor. This is product-learning state, not an ML subsystem.

## Commercial catalog

One versioned Core catalog owns plan terms and explicit market prices. Supported currency architecture: RUB, USD, GBP, EUR, AED. Approved launch self-service plans remain Start/Business/Pro. RU monthly prices: 2990/6990/14990 RUB. Global default monthly prices: 49/119/249 USD. Annual billing remains a 10% discount. Local market prices are explicit catalog entries, never live-FX conversions. Enterprise remains architecture-only/sales-assisted until separately approved.

AI request packs are versioned catalog entries. The legacy +500/349 RUB offer is not treated as long-term approved truth; public top-up must be disabled when no approved active pack exists. Extra CRM remains 349 RUB/month for the approved RU catalog and uses independent market entries globally.

## Payments

Billing domain uses provider-neutral codes `TBANK`, `CLOUDPAYMENTS`, and `YOOKASSA` (legacy). Provider payloads stay behind adapters. Existing YooKassa records are never relabeled. New provider checkout is enabled only when configuration validates and the adapter is production-ready; otherwise UI/API fail closed truthfully.

Payment records may store provider, charge currency, settlement currency, gross amount, processor fee, settled amount and FX data only when the provider supplies them. Processor fee assumptions from financial models never affect customer price calculation.

## Product analytics

Keep the existing event taxonomy and extend it with Revenue Control value events: brief ready/viewed, attention opened/acted, evidence opened, investigation started, insight state/feedback, free message used/exhausted, second source connected, plan selected, checkout/payment/renewal/cancellation. Payment and renewal events are server-authoritative. Persist only necessary first/latest meaningful attribution and workspace/customer linkage.

Activation is business source active + first valid sync + First Revenue Brief ready/viewed; signup alone is not activation. Retention is measured through workspace value events, not DAU targets.

## Security and compatibility

All workspace projections enforce tenant isolation and existing RBAC. Billing writes retain `billing.manage`; webhook verification/idempotency, credential vault, audit history and same-origin protections are preserved. Contract additions are backward compatible; Desktop/Mobile are not modified by Website work and must not be forced to consume new fields.

## External boundaries

T-Bank/SBP and CloudPayments adapters must follow official provider contracts and require explicit credentials/configuration. EU hosting is not claimed until deployed. GigaChat remains default; alternative-provider routing changes only after benchmark evidence. Missing legal facts are blockers, never invented copy.
