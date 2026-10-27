# Metric catalog (calculation version 1)

All metrics are computed in `@aera/metrics` and reached only through `@aera/semantic-layer`.
Money is in integer minor units of the workspace base currency. `null` means unknown.

| Key                                    | Unit  | Trust when healthy | Definition                                                                                                                                   |
| -------------------------------------- | ----- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions`                             | count | VERIFIED           | Web sessions from web-session sources in the period.                                                                                         |
| `new_intents`                          | count | VERIFIED           | Leads created in the period plus outcomes whose identity cluster has no lead.                                                                |
| `leads`                                | count | VERIFIED           | Leads created in the period.                                                                                                                 |
| `qualified_leads`                      | count | VERIFIED           | Leads in state `qualified`, `committed` or `completed`.                                                                                      |
| `committed_outcomes`                   | count | VERIFIED           | Outcomes whose authoritative state is `committed`, `completed` or `refunded`.                                                                |
| `completed_outcomes`                   | count | VERIFIED           | Outcomes whose authoritative state is `completed`.                                                                                           |
| `cancelled_outcomes` / `lost_outcomes` | count | VERIFIED           | Authoritative state `cancelled` / `lost`.                                                                                                    |
| `verified_paid_revenue`                | money | VERIFIED           | Confirmed, non-deleted incoming payments from `paid_revenue`-authoritative connections, deduplicated per identity cluster, in base currency. |
| `refunded_revenue`                     | money | VERIFIED           | Confirmed refunds in the period.                                                                                                             |
| `net_verified_revenue`                 | money | DERIVED            | Verified paid minus refunded.                                                                                                                |
| `expected_revenue`                     | money | VERIFIED           | Expected value of open outcomes (`created`, `qualified`, `committed`) from the authoritative `expected_value` source. Never added to paid.   |
| `committed_revenue`                    | money | DERIVED            | Expected value of committed or completed outcomes that have no payment yet.                                                                  |
| `attributed_verified_revenue`          | money | ATTRIBUTED         | Verified paid revenue with a deterministic channel; `coverage` = attributed / verified.                                                      |
| `repeat_customer_rate`                 | ratio | DERIVED            | Share of customers with a completed outcome in the period who have at least two completed outcomes overall.                                  |
| `customers`                            | count | VERIFIED           | Live customer records in customer sources at the end of the period (snapshot); comparison is the snapshot at the start.                      |
| `avg_verified_revenue_per_completed`   | money | DERIVED            | Verified paid revenue divided by completed outcomes.                                                                                         |
| `lead_to_committed_rate`               | ratio | DERIVED            | Committed outcomes divided by new intents.                                                                                                   |
| `committed_to_completed_rate`          | ratio | DERIVED            | Completed divided by committed outcomes.                                                                                                     |
| `lead_to_completed_rate`               | ratio | DERIVED            | Completed outcomes divided by new intents.                                                                                                   |
| `cancellation_rate`                    | ratio | DERIVED            | Cancelled outcomes divided by all outcomes in the period.                                                                                    |
| `outcome_attribution_coverage`         | ratio | DERIVED            | Attributed completed outcomes divided by completed outcomes.                                                                                 |
| `revenue_attribution_coverage`         | ratio | DERIVED            | Attributed verified revenue divided by verified revenue. Normal ≥ 0.8, warning ≥ 0.5.                                                        |

A metric becomes **DEGRADED** when a contributing connection is unhealthy or stale (>60 min),
a high/critical Data Quality issue lists it, >5% of outcomes have an unmapped status, or
payments in another currency exist in the period (money metrics other than expected revenue). It is **UNAVAILABLE** with a reason when no
connected source can supply it.

## Advertising (ADR-018)

Ad spend comes from auxiliary ad-platform sources (capability `adSpend`): the `spend` of their
`marketing_performance` rows (one row per day × campaign with the platform's cost, impressions
and clicks). Marketing rows without spend (e.g. email events) are not cost. Spend is a cost: it
has no `RevenueType` and is never added to or netted into a revenue metric.

| Key             | Unit  | Trust when healthy | Definition                                                                                                                      | Unavailable when                                                 |
| --------------- | ----- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `ad_spend`      | money | VERIFIED           | Sum of `marketing_performance` spend in the period, base currency, as reported by the platform.                                 | No spend source (`SPEND_SOURCE_NOT_CONNECTED`); not synced yet.  |
| `cost_per_lead` | money | DERIVED            | `ad_spend` divided by `new_intents`, rounded to a minor unit.                                                                   | No spend source; no intent source; no intents in the period.     |
| `cac`           | money | DERIVED            | `ad_spend` divided by customers whose first verified payment (all synced history) is in the period, linked deterministically.   | No spend source; no paid-revenue source; no new paying customer. |
| `romi`          | ratio | DERIVED            | (`verified_paid_revenue` − `ad_spend`) / `ad_spend`. Only verified paid revenue; expected or committed revenue never enters it. | No spend source; no paid-revenue source; spend is 0.             |

## Forecast (P1)

| Key                         | Unit  | Trust when healthy | Definition                                                                                      | Unavailable when                                        |
| --------------------------- | ----- | ------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `weighted_pipeline_revenue` | money | ESTIMATED          | Open outcomes weighted by stage (`created` 0.2, `qualified` 0.5, `committed` 0.8). Unknown ≠ 0. | No expected-value source; every open deal has no value. |
| `projected_month_revenue`   | money | ESTIMATED          | Verified paid in the period plus weighted pipeline. Plan/gap live on the Revenue Control DTO.   | Paid and pipeline both unknown.                         |

Spend in another currency is excluded, never converted, and makes the spend metrics DEGRADED;
payments in another currency also degrade `romi`.

**Per-campaign return** (`Analysis.campaigns`): spend, impressions and clicks per platform
campaign. `attributedRevenue` and `romi` are filled only when the campaign declares the UTM
values of its links (e.g. `utm_campaign` = the platform's campaign-id macro) and exactly one
campaign carries that value: then they are the verified paid revenue whose first deterministic
touch (ADR-009) had that `utm_campaign` (and `utm_source`, when declared). Otherwise both are
`null` (rendered «—»); the workspace total `romi` is still shown.

## Pinned KPIs

The KPI strip of a user is stored in that user's overview layout,
`kpi_strip.config.metricKeys` (`dashboard_layouts`, one row per user and workspace). There is no
separate preference table.

- Pinnable keys: `PINNABLE_KPI_METRIC_KEYS` in `@aera/domain` — the overview set plus
  `expected_revenue`, `new_intents` and `cancellation_rate`. A user pins 3–4 of them
  (`PUT /v1/workspaces/:id/kpi-preference`, permission `dashboard.layout.manage`); `DELETE`
  resets to automatic. `GET` (permission `analytics.read`) returns the resolved preference,
  every option with its availability and the KPI values.
- Resolution (`resolveKpis` in `@aera/semantic-layer`), deterministic for the same layout and
  data: no stored keys → automatic (`selectHomeKpis`); unknown, duplicate and structurally
  unavailable keys (`SOURCE_NOT_CONNECTED`, `CAPABILITY_MISSING`, `SPEND_SOURCE_NOT_CONNECTED`)
  are dropped; more than 4 keeps the first 4; fewer than 3 is filled from `selectHomeKpis`. A
  key that is only temporarily unknown (first sync, too little data) keeps its slot as `null`.
- Every KPI carries `value`, `comparisonValue`, `change`, `delta` (current − comparison in the
  metric unit), `direction` (`up`/`down`/`flat`) and `comparisonAvailability`. Without a
  comparison value, `change`, `delta` and `direction` are `null` — never 0%.
- Consumers of the same resolution: `GET /dashboard` (`kpis`), the Telegram summary, Mini App and
  daily digest of the linked user (`telegram_accounts.user_id`). The cabinet notification digest is
  sent to all members of a workspace and keeps the automatic selection.
