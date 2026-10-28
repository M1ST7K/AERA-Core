import { isInPeriod, type ExplainedRecord } from '@aera/domain'
import {
  aggregateFacts,
  factAggregation,
  METRIC_COMPONENTS,
  metricFacts,
  type Analysis,
  type AnalysisInput,
  type FactAggregation,
  type MetricFact,
  type MetricKey,
} from '@aera/metrics'

export type MetricExplanation = {
  /** Included rows first (they make the number), then rows left out with a reason. */
  records: ExplainedRecord[]
  /** The rows that make the number, for paging, sorting and breakdowns. */
  facts: MetricFact[]
  aggregation: FactAggregation | null
  /** What the included rows add up to; equals the metric value for an additive metric. */
  total: number | null
  /** Additive metrics a ratio or estimate is calculated from. */
  components: MetricKey[]
  /** Machine reason when this metric has no record path of its own. */
  reason: 'METRIC_NOT_RECORD_BACKED' | null
}

const PAYMENT_METRICS: ReadonlySet<string> = new Set([
  'verified_paid_revenue',
  'net_verified_revenue',
  'attributed_verified_revenue',
])

export function explainedRecord(
  fact: MetricFact,
  revenueType: string | null,
  currency: string,
): ExplainedRecord {
  return {
    id: fact.id,
    connectionId: fact.connectionId,
    canonicalType: fact.canonicalType,
    occurredAt: fact.occurredAt,
    label: fact.label,
    // Net revenue is never a row type: its rows are paid and refunded records.
    revenueType:
      fact.kind === 'refund'
        ? 'REFUNDED_REVENUE'
        : revenueType === 'NET_VERIFIED_REVENUE'
          ? 'VERIFIED_PAID_REVENUE'
          : revenueType,
    amountMinor: fact.amountMinor,
    currency: fact.amountMinor === null ? null : currency,
    contribution: 'included',
    exclusionReason: fact.amountMinor === null && revenueType ? 'AMOUNT_UNKNOWN' : null,
    sign: fact.sign,
    channel: fact.channel,
    state: fact.state,
    source: {
      provider: fact.provider,
      providerEntityType: fact.providerEntityType,
      providerEntityId: fact.providerEntityId,
    },
  }
}

/**
 * Records that explain one aggregate. Rows come from the same resolution the metric used, so the
 * included rows of an additive metric add up to exactly its value (the "do not trust the chart"
 * rule). Paid and refunded rows keep their own revenue types; a refund lowers net revenue through
 * `sign: -1`, never through a blended amount. Ratios and estimates name their components.
 */
export function explainMetric(
  metricKey: MetricKey,
  analysis: Analysis,
  input: AnalysisInput,
): MetricExplanation {
  const aggregation = factAggregation(metricKey)
  const facts = metricFacts(input, analysis, metricKey)
  const components = METRIC_COMPONENTS[metricKey] ?? []
  if (!aggregation || !facts)
    return {
      records: [],
      facts: [],
      aggregation: null,
      total: null,
      components,
      reason: 'METRIC_NOT_RECORD_BACKED',
    }
  const metric = analysis.metrics[metricKey]
  const currency = input.workspace.baseCurrency
  const revenueType = metric.revenueType ?? null
  const records = facts.map((f) => explainedRecord(f, revenueType, currency))
  // Payments in another currency are not converted, so they are shown as left out, not hidden.
  if (PAYMENT_METRICS.has(metricKey))
    for (const r of analysis.resolution.currencyMismatches) {
      if (r.attributes.direction === 'refund' || !isInPeriod(r.occurredAt, analysis.period))
        continue
      records.push({
        id: r.id,
        connectionId: r.connectionId,
        canonicalType: r.canonicalType,
        occurredAt: r.occurredAt,
        label: r.attributes.displayLabel ?? null,
        revenueType,
        amountMinor: r.attributes.amount?.amountMinor ?? null,
        currency: r.attributes.amount?.currency ?? null,
        contribution: 'excluded',
        exclusionReason: 'CURRENCY_MISMATCH',
        sign: 1,
        channel: null,
        state: null,
        source: {
          provider: r.provenance.provider,
          providerEntityType: r.source.providerEntityType,
          providerEntityId: r.source.providerEntityId,
        },
      })
    }
  return {
    records,
    facts,
    aggregation,
    total: metric.value === null ? null : aggregateFacts(facts, aggregation),
    components,
    reason: null,
  }
}
