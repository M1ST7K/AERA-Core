import type { ExplainedRecord, MetricResult } from '@aera/domain'
import type { Analysis } from '@aera/metrics'
import type { DimensionLimitation } from '@aera/semantic-layer'

const METRIC_KEYS = [
  'verified_paid_revenue',
  'refunded_revenue',
  'net_verified_revenue',
  'expected_revenue',
  'committed_revenue',
  'attributed_verified_revenue',
  'sessions',
  'new_intents',
  'completed_outcomes',
  'committed_outcomes',
] as const

/** Prefix spreadsheet formulas. Null stays an empty cell, never 0. */
function cell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return ''
  const text = typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value)
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

function line(values: Array<string | number | boolean | null | undefined>): string {
  return values.map(cell).join(',')
}

/**
 * Filtered analytics export. Revenue types stay on separate rows. Net is not a sum column.
 */
export function analyticsCsv(input: {
  analysis: Analysis
  comparison: Analysis
  limitations: DimensionLimitation[]
  records: ExplainedRecord[]
}): string {
  const rows = [
    line([
      'section',
      'key',
      'revenue_type',
      'value',
      'comparison_value',
      'trust',
      'availability',
      'unavailable_reason',
      'currency',
    ]),
  ]
  for (const key of METRIC_KEYS) {
    const metric = input.analysis.metrics[key]
    const comparison = input.comparison.metrics[key]
    rows.push(metricLine('metric', metric, comparison?.value ?? null))
  }
  rows.push(
    line([
      'section',
      'channel',
      'intents',
      'committed',
      'completed',
      'verified_revenue',
      'attributed',
    ]),
  )
  for (const source of input.analysis.sources) {
    rows.push(
      line([
        'source',
        source.channel,
        source.intents,
        source.committed,
        source.completed,
        source.verifiedRevenue,
        source.attributed,
      ]),
    )
  }
  rows.push(line(['section', 'date', 'verified_paid', 'refunded']))
  for (const day of input.analysis.revenue.daily) {
    rows.push(line(['daily', day.date, day.verifiedPaid, day.refunded]))
  }
  rows.push(
    line([
      'section',
      'record_id',
      'canonical_type',
      'revenue_type',
      'amount_minor',
      'contribution',
      'exclusion_reason',
      'occurred_at',
      'connection_id',
      'provider_entity_id',
    ]),
  )
  for (const record of input.records) {
    rows.push(
      line([
        'record',
        record.id,
        record.canonicalType,
        record.revenueType,
        record.amountMinor,
        record.contribution,
        record.exclusionReason,
        record.occurredAt,
        record.connectionId,
        record.source.providerEntityId,
      ]),
    )
  }
  if (input.limitations.length > 0) {
    rows.push(line(['section', 'code', 'dimension']))
    for (const limitation of input.limitations) {
      rows.push(line(['limitation', limitation.code, limitation.dimension]))
    }
  }
  return `\uFEFF${rows.join('\n')}\n`
}

function metricLine(section: string, metric: MetricResult, comparison: number | null): string {
  return line([
    section,
    metric.key,
    metric.revenueType ?? null,
    metric.value,
    comparison,
    metric.trust,
    metric.availability,
    metric.unavailableReason ?? null,
    metric.currency ?? null,
  ])
}
