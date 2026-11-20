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

### Deal forecast (market TZ item 9)

Served by `GET /v1/workspaces/:id/analytics/deal-forecast` (`DealForecast`, version 1) and listed in
code as `DEAL_FORECAST_METRICS`. Unlike `weighted_pipeline_revenue`, which uses fixed state
weights, these rest on the workspace's own closed deals of the last 365 days. They are expected
revenue and never mix with paid. Details: [docs/product/deal-forecast.md](../product/deal-forecast.md).

| Key                            | Unit  | Trust when healthy | Definition                                                                                                                                                                      | Unavailable when                                                                    |
| ------------------------------ | ----- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `deal_win_probability`         | ratio | ESTIMATED          | Smoothed win rate of closed deals of the same pipeline that reached the deal's stage (needs known transitions), else of its pipeline; adjusted for age, channel and moves back. | Fewer than 10 closed deals in the stage and in the pipeline (`NOT_ENOUGH_HISTORY`). |
| `deal_expected_revenue`        | money | ESTIMATED          | Deal amount × `deal_win_probability`, base currency.                                                                                                                            | No probability; amount unknown (`AMOUNT_UNKNOWN`) or in another currency.           |
| `historical_weighted_pipeline` | money | ESTIMATED          | Σ `deal_expected_revenue` over open deals, one per linked identity cluster; disconnected sources excluded.                                                                      | No open deal has both a probability and an amount.                                  |

A deal's trust is **DEGRADED** when its source connection is degrading. The total is
**DEGRADED** when any open deal could not be weighted or any weighted deal is degraded.

Spend in another currency is excluded, never converted, and makes the spend metrics DEGRADED;
payments in another currency also degrade `romi`.

**Per-campaign return** (`Analysis.campaigns`): spend, impressions and clicks per platform
campaign. `attributedRevenue` and `romi` are filled only when the campaign declares the UTM
values of its links (e.g. `utm_campaign` = the platform's campaign-id macro) and exactly one
campaign carries that value: then they are the verified paid revenue whose first deterministic
touch (ADR-009) had that `utm_campaign` (and `utm_source`, when declared). Otherwise both are
`null` (rendered «—»); the workspace total `romi` is still shown.

### CAC breakdown (`Analysis.cac`, formula version 1)

`GET /v1/workspaces/:id/analytics/cac` (permission `analytics.read`) returns rows per ad account,
per acquisition channel and per campaign, plus the workspace `cac` metric for the same period.

- **Formula.** `cac = round(spend ÷ acquired)` in base-currency minor units. `spend` is the
  `marketing_performance` spend of the slice in the period. `acquired` is the number of customers
  whose first counted verified payment over all synced history is in the period (the rule of the
  `cac` metric) and whose first payment is deterministically attributed to the slice. Leads,
  clicks or platform conversions never stand in for `acquired`.
- **Identity.** Account: `connectionId::externalAccountId`. The account ID is the provider's
  account ID from the preset (`customerId`, `adAccountId`, Direct `Client-Login`, the statistics
  `user_id`); it is empty when the report has none. Campaign: `connectionId::campaignId`. Channel:
  the attribution channel key. Display names are labels only.
- **Linking.** A campaign is linked when it declares a `utm_campaign` that no other campaign
  claims. An acquisition belongs to it when its first-touch session carries that `utm_campaign`
  (and the declared `utm_source`). An account has `acquired` only when every campaign with spend
  in it is linked. Otherwise `acquired` is `null`. The channel of spend is the `utm_source` /
  `utm_medium` the customer declared for the ad account; undeclared spend has no channel.
- **Unavailable** (`cac: null`, reason in `unavailableReason`):
  - `SPEND_SOURCE_NOT_CONNECTED`: no rows at all.
  - `PAYMENTS_NOT_CONNECTED`
  - `SPEND_NOT_MAPPED`: the channel has acquisitions but no spend declared for it.
  - `ACQUISITION_NOT_LINKED`
  - `NO_ACQUISITIONS`: spend without acquisitions, so there is no division by zero.
- **Degraded.** A row is `degraded` when spend in another currency was excluded or its
  connection is unhealthy.

## Source reconciliation (B4)

`GET /v1/workspaces/:id/reconciliation?offset=N` (permission `analytics.read`, `offset` 0–12,
default 1 = the last finished business period) compares the same business period across source
groups: advertising (category `advertising`), CRM (`crm`, `sales`) and accounting (`erp`).

- **Period.** The workspace reporting period (calendar month, quarter or rolling 30 days),
  bounded at local midnight in the workspace timezone.
- **Measures.**

| Measure            | Compared                                  | Authority (denominator) |
| ------------------ | ----------------------------------------- | ----------------------- |
| `leads`            | ad platform conversions vs CRM leads      | CRM                     |
| `deals`            | CRM deals vs accounting deals             | CRM                     |
| `completed`        | CRM vs accounting completed deals         | CRM                     |
| `expected_revenue` | CRM vs accounting expected revenue        | CRM                     |
| `verified_revenue` | CRM vs accounting verified/posted revenue | accounting              |

- **Gap.** `percent = |from − to| × 100 ÷ authority`, rounded to 0.1.
- **Status of each comparison**, decided in this order:
  1. `unavailable`: a side has no connected source or no data for the measure.
  2. `immature`: the period ended less than the grace ago. Grace is advertising 7 days, CRM 2,
     accounting 5.
  3. `stale`: a source is degraded or has not synced since the period matured.
  4. `small_denominator`: the authority is below 10 (counts) or 100 000 minor units (money). No
     percent is shown.
  5. `ok` or `mismatch`: `mismatch` when `percent ≥ threshold`.
- **Threshold.** The default is 20 %. A workspace sets an integer 1–100 with
  `PATCH /v1/workspaces/:id` `{ reconciliationThresholdPercent }`; `null` resets it to the
  default. The value is stored in `workspaces.reconciliation_threshold_percent`.
- **Alert.** The latest mature period (offsets 1–3) with a `mismatch` produces one
  `SOURCE_RECONCILIATION_GAP` insight (critical, `DERIVED`, or `DEGRADED` when a source is
  degraded). Its id is keyed by the period start. Telegram sends it through `composeSignalAlert`
  under the key `signal:<insight id>`, so a persisting gap is sent once per period. Immature,
  stale, small-denominator and unknown comparisons never alert.
- **Known gap.** The ad-platform presets do not map platform conversions, so `leads` is usually
  `unavailable`.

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

## Paid by payment source (home revenue card)

`GET /v1/workspaces/:id/revenue-sources` (permission `analytics.read`, same period params as
`/revenue`: `days` or `from`+`to`) returns paid money per payment source plus one total. Core:
`computePaymentSources` in `@aera/metrics`.

- A payment is a canonical `payment` record that is confirmed, `direction: incoming`, not
  deleted and not marked «not from a customer». Bank receipts, cash-register/fiscal receipts,
  card acquiring and incoming-payment / cash-in documents of accounting and inventory systems
  are all normalised to it. Orders, shipments, invoices and expected value never count;
  refunds are neither added nor subtracted. Only connected sources with the `payments`
  capability are listed; other currencies are not converted and are left out.
- Unknown is `null`: a source with no payment in the period, or a payment without an amount,
  gives `paidMinor: null`, never 0 or a partial sum.
- `total` removes the same payment seen in two sources (`dedupePayments`): different
  connections, same currency, same known amount in minor units, within 24 h
  (`PAYMENT_DEDUP_WINDOW_MS`), matched one-to-one (closest first); the earlier one is kept.
  `duplicatesRemoved` counts removals in the period. Per-source figures stay each source's own.
- `mainSource` is the workspace setting `mainRevenueSource` (`all` or a connection id), changed
  by `PUT /v1/workspaces/:id/revenue-sources/main` `{ mainSource }` (permission
  `workspace.update`: owner/admin; audited as `workspace_changed`). While unset, or if the chosen
  source is removed, the default applies (`mainSourceIsDefault: true`): the first connected
  source of category `payments` (banks), else the first payment-capable source, else `all`.
  `daily` follows the main source, or the deduplicated total for `all`.

## Workspace metric catalog (cabinet widgets, reports, exports)

`GET /workspaces/:id/metric-catalog` lists every number the cabinet can show for a workspace, built
from what really arrived (`apps/api/src/metric-catalog.ts`). Families and stable ids:

| Family     | Id                                                | Source of the value                                                                                                                                    |
| ---------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `analysis` | `a.<metric_key>`                                  | The analysis metrics above (same trust and availability).                                                                                              |
| `crm`      | `crm.<measure>`                                   | Native CRM totals (`open_deals`, `open_amount`, `new_deals`, `won_deals`, `won_amount`, `lost_deals`, `win_rate`, `avg_won_amount`, `avg_cycle_days`). |
| `source`   | `s.<connection>.<canonical_type>.<field>[.<CUR>]` | Sum of a numeric canonical field, or `count` of records, of one connection. Money stays per currency.                                                  |
| `products` | `p.<connection>.<measure>`                        | Product archive facts (SKU, stock, stock value, sales, returns) — the same facts Ask AERA quotes.                                                      |

Rules: a period before a source's first record is `null`, not 0; money is minor units and never
summed across currencies; `values`, `rows` and `export` compute through one function, so a widget,
a report and an export agree for the same period. Boards (`metric-boards/home`, personal and company)
and reports (`metric-reports`) store only widget placement and metric ids in workspace documents.
The Home widget layout (`metric-boards/home-layout`, personal and company default) is a separate
versioned document: `{ desktop, tablet?, phone }` lists of `{ id, type, x, y, w, h | size, settings? }`
on a 12- and 6-column grid (1–6 rows, no overlaps). Settings hold identifiers only, never numbers.
