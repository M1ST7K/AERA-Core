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
| `ad_spend`                             | money | OBSERVED           | Advertising spend reported by connected ad platforms in workspace base currency.                                                             |
| `impressions`                          | count | OBSERVED           | Advertising impressions reported by connected ad platforms.                                                                                  |
| `clicks`                               | count | OBSERVED           | Advertising clicks reported by connected ad platforms.                                                                                       |
| `ctr`                                  | ratio | DERIVED            | Advertising clicks divided by impressions.                                                                                                   |
| `cpc`                                  | money | DERIVED            | Advertising spend divided by clicks.                                                                                                         |
| `cpm`                                  | money | DERIVED            | Advertising spend per one thousand impressions.                                                                                              |
| `conversions`                          | count | OBSERVED           | Conversions reported by the advertising platform.                                                                                            |
| `cpa`                                  | money | DERIVED            | Advertising spend divided by advertising conversions.                                                                                        |
| `conversion_value`                     | money | OBSERVED           | Provider-reported conversion value. It is kept separate from verified paid revenue.                                                          |
| `roas`                                 | ratio | ATTRIBUTED         | Deterministically attributed verified paid revenue divided by advertising spend; never uses provider conversion value as realized revenue.   |

A metric becomes **DEGRADED** when a contributing connection is unhealthy or stale (>60 min),
a high/critical Data Quality issue lists it, >5% of outcomes have an unmapped status, or
payments in another currency exist in the period (money metrics other than expected revenue). Advertising money metrics are **UNAVAILABLE**
with `CURRENCY_CONVERSION_REQUIRED` when provider currency differs from the workspace base currency. A metric is **UNAVAILABLE** with a reason
when no connected source can supply it.
