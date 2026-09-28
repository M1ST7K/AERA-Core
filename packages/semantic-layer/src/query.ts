import type { MetricAvailability, TrustClass } from '@aera/domain'
import {
  metricDefinition,
  type Analysis,
  type AnalyticsDimension,
  type MetricKey,
  type SourceRow,
} from '@aera/metrics'

export class AnalyticsQueryError extends Error {
  constructor(
    readonly code:
      'UNKNOWN_METRIC' | 'UNSUPPORTED_DIMENSION' | 'TOO_MANY_DIMENSIONS' | 'UNSUPPORTED_TIME_GRAIN',
    message: string,
  ) {
    super(message)
    this.name = 'AnalyticsQueryError'
  }
}

export type AnalyticsQuery = {
  metricKey: string
  dimensions: AnalyticsDimension[]
  timeGrain?: 'period' | 'day'
}

export type AnalyticsQueryRow = {
  dimensions: Record<string, string>
  value: number | null
  comparisonValue: number | null
  change: number | null
  trust: TrustClass
  availability: MetricAvailability
}

export type AnalyticsSeriesPoint = {
  at: string
  value: number
}

export type AnalyticsQueryResult = {
  definition: NonNullable<ReturnType<typeof metricDefinition>>
  current: Analysis['metrics'][MetricKey]
  comparison: Analysis['metrics'][MetricKey]
  rows: AnalyticsQueryRow[]
  series: AnalyticsSeriesPoint[]
  warnings: string[]
}

const channelValue: Partial<Record<MetricKey, (row: SourceRow) => number | null>> = {
  sessions: (row) => row.sessions,
  new_intents: (row) => row.intents,
  committed_outcomes: (row) => row.committed,
  completed_outcomes: (row) => row.completed,
  verified_paid_revenue: (row) => row.verifiedRevenue,
  attributed_verified_revenue: (row) => (row.attributed ? row.verifiedRevenue : null),
  avg_verified_revenue_per_completed: (row) => row.revenuePerCompleted,
  lead_to_completed_rate: (row) => row.leadToCompletedRate,
}

function relativeChange(value: number | null, comparison: number | null): number | null {
  return value === null || comparison === null || comparison === 0
    ? null
    : (value - comparison) / Math.abs(comparison)
}

function channelRows(
  current: Analysis,
  comparison: Analysis,
  metricKey: MetricKey,
): AnalyticsQueryRow[] {
  const valueOf = channelValue[metricKey]
  if (!valueOf) throw new AnalyticsQueryError('UNSUPPORTED_DIMENSION', metricKey)

  const previous = new Map(comparison.sources.map((row) => [row.channel, row]))
  return current.sources
    .map((row) => {
      const value = valueOf(row)
      const comparisonValue = previous.has(row.channel) ? valueOf(previous.get(row.channel)!) : null
      return {
        dimensions: { acquisition_channel: row.channel },
        value,
        comparisonValue,
        change: relativeChange(value, comparisonValue),
        trust: current.metrics[metricKey].trust,
        availability: current.metrics[metricKey].availability,
      }
    })
    .filter(
      (row) =>
        metricKey !== 'attributed_verified_revenue' ||
        row.value !== null ||
        row.comparisonValue !== null,
    )
}

function dailySeries(current: Analysis, metricKey: MetricKey): AnalyticsSeriesPoint[] {
  const valueOf: Partial<Record<MetricKey, (row: Analysis['revenue']['daily'][number]) => number>> =
    {
      verified_paid_revenue: (row) => row.verifiedPaid,
      refunded_revenue: (row) => row.refunded,
      net_verified_revenue: (row) => row.verifiedPaid - row.refunded,
    }
  const pick = valueOf[metricKey]
  if (!pick) throw new AnalyticsQueryError('UNSUPPORTED_TIME_GRAIN', metricKey)
  return current.revenue.daily.map((row) => ({ at: row.date, value: pick(row) }))
}

export function queryAnalytics(
  analysis: { current: Analysis; comparison: Analysis },
  query: AnalyticsQuery,
): AnalyticsQueryResult {
  const definition = metricDefinition(query.metricKey)
  if (!definition) throw new AnalyticsQueryError('UNKNOWN_METRIC', query.metricKey)
  if (query.dimensions.length > 1)
    throw new AnalyticsQueryError('TOO_MANY_DIMENSIONS', 'Only one dimension is supported')
  for (const dimension of query.dimensions)
    if (!definition.allowedDimensions.includes(dimension))
      throw new AnalyticsQueryError(
        'UNSUPPORTED_DIMENSION',
        `${definition.key} does not support ${dimension}`,
      )

  const timeGrain = query.timeGrain ?? 'period'
  if (!definition.timeGrains.includes(timeGrain))
    throw new AnalyticsQueryError(
      'UNSUPPORTED_TIME_GRAIN',
      `${definition.key} does not support ${timeGrain}`,
    )
  if (timeGrain === 'day' && query.dimensions.length > 0)
    throw new AnalyticsQueryError(
      'UNSUPPORTED_DIMENSION',
      'Daily series do not support dimensions in the first production slice',
    )

  const metricKey = definition.key
  const current = analysis.current.metrics[metricKey]
  const comparison = analysis.comparison.metrics[metricKey]
  const warnings = new Set<string>()
  if (current.availability === 'degraded') warnings.add('DATA_DEGRADED')
  if (current.availability === 'unavailable') warnings.add('DATA_UNAVAILABLE')
  if (current.unavailableReason) warnings.add(current.unavailableReason)
  if (
    query.dimensions.includes('acquisition_channel') &&
    analysis.current.sources.some((row) => !row.attributed)
  )
    warnings.add('UNATTRIBUTED_DATA_PRESENT')

  return {
    definition,
    current,
    comparison,
    rows:
      timeGrain === 'period' && query.dimensions.includes('acquisition_channel')
        ? channelRows(analysis.current, analysis.comparison, metricKey)
        : [],
    series: timeGrain === 'day' ? dailySeries(analysis.current, metricKey) : [],
    warnings: [...warnings],
  }
}
