import { UNATTRIBUTED_CHANNEL } from '@aera/attribution'
import {
  ATTRIBUTION_COVERAGE_THRESHOLDS,
  isConnectionDegrading,
  type BusinessGraphEdge,
  type CanonicalRecord,
  type Connection,
  type DataQualityIssue,
  type Investigation,
  type InvestigationConfidence,
  type MetricResult,
  type Period,
  type TrustClass,
} from '@aera/domain'
import { STALE_AFTER_SECONDS, type Analysis, type MetricKey } from '@aera/metrics'
import { detectLatestPointAnomaly, type AnomalyDetectorType, type TimeSeriesPoint } from './anomaly'
import {
  correlateDailySeries,
  correlationEvidenceScore,
  type CorrelationPoint,
} from './correlation'

export * from './anomaly'
export * from './correlation'

export const INSIGHT_TYPES = [
  'LEAD_TO_OUTCOME_DROP',
  'OUTCOME_COMPLETION_DROP',
  'CANCELLATION_SPIKE',
  'REVENUE_DROP',
  'REVENUE_ANOMALY',
  'AVERAGE_VALUE_DROP',
  'SOURCE_QUALITY_GAP',
  'ATTRIBUTION_COVERAGE_LOW',
  'CONNECTION_STALE',
  'SCHEMA_MAPPING_BROKEN',
  'UNMATCHED_PAYMENT_SPIKE',
  'CROSS_SOURCE_CONFLICT_SPIKE',
] as const
export type InsightType = (typeof INSIGHT_TYPES)[number]

export type InsightSeverity = 'critical' | 'warning' | 'info'

export type InsightEvidence = {
  metricKey: string
  current: number | null
  comparison: number | null
  unit: MetricResult['unit'] | 'text'
  note?: string
}

/** Evidence-backed insight card (blueprint §42). Wording is resolved from keys in the client. */
export type Insight = {
  id: string
  type: InsightType
  severity: InsightSeverity
  trust: TrustClass
  titleKey: string
  params: Record<string, string | number>
  magnitude: number | null
  evidence: InsightEvidence[]
  period: Period
  comparisonPeriod: Period
  affected: Array<{ kind: 'connection' | 'channel' | 'metric'; id: string }>
  nextView: 'funnel' | 'sources' | 'revenue' | 'data-quality' | 'integrations'
  calculationVersion: number
  anomaly?: {
    detectorType: AnomalyDetectorType
    observedAt: string
    dimensions: Record<string, string>
  }
}

export type InsightContext = {
  current: Analysis
  comparison: Analysis
  connections: Connection[]
  issues: DataQualityIssue[]
  now: Date
}

/** Blueprint §75. Rules operate on metrics only — never on provider raw data. */
export type InsightRule = {
  key: InsightType
  requiredMetrics: MetricKey[]
  minimumCoverage?: number
  evaluate(ctx: InsightContext): Insight | null
}

const RULES_VERSION = 1
const RELATIVE_DROP = 0.1

const utcDay = (date: Date) => date.toISOString().slice(0, 10)

const nextUtcDay = (day: string) => {
  const date = new Date(`${day}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + 1)
  return utcDay(date)
}

function completeRevenueDays({ current, comparison, now }: InsightContext): TimeSeriesPoint[] {
  const currentMetric = current.metrics.verified_paid_revenue
  const comparisonMetric = comparison.metrics.verified_paid_revenue
  if (
    currentMetric.availability === 'unavailable' ||
    comparisonMetric.availability === 'unavailable' ||
    currentMetric.value === null ||
    comparisonMetric.value === null
  )
    return []

  const completeThrough = Math.min(
    Date.parse(current.period.to),
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  )
  if (!Number.isFinite(completeThrough) || completeThrough <= Date.parse(current.period.from))
    return []

  const targetDay = utcDay(new Date(completeThrough - 1))
  if (targetDay < current.period.from.slice(0, 10)) return []

  const values = new Map<string, number>()
  for (const point of [...comparison.revenue.daily, ...current.revenue.daily])
    values.set(point.date, point.verifiedPaid)

  const result: TimeSeriesPoint[] = []
  for (let day = comparison.period.from.slice(0, 10); day <= targetDay; day = nextUtcDay(day))
    result.push({ at: day, value: values.get(day) ?? 0 })
  return result
}

const change = (current: number | null, previous: number | null) =>
  current === null || previous === null || previous === 0 ? null : (current - previous) / previous

const weakestTrust = (...metrics: MetricResult[]): TrustClass =>
  metrics.some((m) => m.trust === 'DEGRADED')
    ? 'DEGRADED'
    : metrics.some((m) => m.trust === 'ATTRIBUTED')
      ? 'ATTRIBUTED'
      : 'DERIVED'

function comparisonRule(
  key: InsightType,
  metric: MetricKey,
  options: {
    direction: 'drop' | 'rise'
    threshold: number
    titleKey: string
    nextView: Insight['nextView']
    minCurrent?: number
  },
): InsightRule {
  return {
    key,
    requiredMetrics: [metric],
    evaluate({ current, comparison }) {
      const a = current.metrics[metric]
      const b = comparison.metrics[metric]
      if (a.availability === 'unavailable' || b.availability === 'unavailable') return null
      const delta = change(a.value, b.value)
      if (delta === null) return null
      const triggered =
        options.direction === 'drop' ? delta <= -options.threshold : delta >= options.threshold
      if (!triggered || (options.minCurrent !== undefined && (a.value ?? 0) < options.minCurrent))
        return null
      return {
        id: `${key}:${current.period.from}`,
        type: key,
        severity: Math.abs(delta) >= options.threshold * 2 ? 'critical' : 'warning',
        trust: weakestTrust(a, b),
        titleKey: options.titleKey,
        params: { percent: Math.round(Math.abs(delta) * 100) },
        magnitude: delta,
        evidence: [{ metricKey: metric, current: a.value, comparison: b.value, unit: a.unit }],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'metric', id: metric }],
        nextView: options.nextView,
        calculationVersion: RULES_VERSION,
      }
    },
  }
}

export const INSIGHT_RULES: InsightRule[] = [
  {
    key: 'REVENUE_ANOMALY',
    requiredMetrics: ['verified_paid_revenue'],
    evaluate(ctx) {
      const anomaly = detectLatestPointAnomaly(completeRevenueDays(ctx))
      if (!anomaly) return null
      const currentMetric = ctx.current.metrics.verified_paid_revenue
      const comparisonMetric = ctx.comparison.metrics.verified_paid_revenue
      return {
        id: `REVENUE_ANOMALY:${anomaly.at}`,
        type: 'REVENUE_ANOMALY',
        severity:
          Math.abs(anomaly.relativeDeviation) >= 0.5 ||
          (anomaly.robustScore ?? 0) >= 8 ||
          (anomaly.standardScore ?? 0) >= 4
            ? 'critical'
            : 'warning',
        trust: weakestTrust(currentMetric, comparisonMetric),
        titleKey:
          anomaly.direction === 'high' ? 'insight.revenueAnomalyHigh' : 'insight.revenueAnomalyLow',
        params: {
          percent: Math.round(Math.abs(anomaly.relativeDeviation) * 100),
          date: anomaly.at,
        },
        magnitude: anomaly.relativeDeviation,
        evidence: [
          {
            metricKey: 'verified_paid_revenue',
            current: anomaly.value,
            comparison: anomaly.baseline,
            unit: 'money',
            note: `${
              anomaly.detectorType === 'seasonal_weekday_median_mad'
                ? 'seasonal_weekday_baseline'
                : anomaly.detectorType === 'rolling_mean_std'
                  ? 'rolling_mean_baseline'
                  : anomaly.detectorType === 'static_threshold'
                    ? 'static_threshold'
                    : 'median_baseline'
            }:${anomaly.sampleSize};${
              anomaly.standardScore !== undefined
                ? `standard_score:${anomaly.standardScore.toFixed(2)}`
                : `robust_score:${anomaly.robustScore?.toFixed(2) ?? 'constant'}`
            };confidence:${anomaly.confidence}`,
          },
        ],
        period: ctx.current.period,
        comparisonPeriod: ctx.comparison.period,
        affected: [{ kind: 'metric', id: 'verified_paid_revenue' }],
        nextView: 'revenue',
        calculationVersion: 1,
        anomaly: {
          detectorType: anomaly.detectorType,
          observedAt: anomaly.at,
          dimensions: { scope: 'workspace', metric: 'verified_paid_revenue' },
        },
      }
    },
  },
  comparisonRule('REVENUE_DROP', 'verified_paid_revenue', {
    direction: 'drop',
    threshold: RELATIVE_DROP,
    titleKey: 'insight.revenueDrop',
    nextView: 'revenue',
  }),
  comparisonRule('LEAD_TO_OUTCOME_DROP', 'lead_to_committed_rate', {
    direction: 'drop',
    threshold: RELATIVE_DROP,
    titleKey: 'insight.leadToOutcomeDrop',
    nextView: 'funnel',
  }),
  comparisonRule('OUTCOME_COMPLETION_DROP', 'committed_to_completed_rate', {
    direction: 'drop',
    threshold: RELATIVE_DROP,
    titleKey: 'insight.completionDrop',
    nextView: 'funnel',
  }),
  comparisonRule('AVERAGE_VALUE_DROP', 'avg_verified_revenue_per_completed', {
    direction: 'drop',
    threshold: RELATIVE_DROP,
    titleKey: 'insight.averageValueDrop',
    nextView: 'revenue',
  }),
  comparisonRule('CANCELLATION_SPIKE', 'cancellation_rate', {
    direction: 'rise',
    threshold: 0.3,
    titleKey: 'insight.cancellationSpike',
    nextView: 'funnel',
  }),
  {
    key: 'SOURCE_QUALITY_GAP',
    requiredMetrics: ['lead_to_completed_rate', 'revenue_attribution_coverage'],
    minimumCoverage: ATTRIBUTION_COVERAGE_THRESHOLDS.warning,
    evaluate({ current, comparison }) {
      const coverage = current.metrics.revenue_attribution_coverage.value
      const overall = current.metrics.lead_to_completed_rate.value
      // Blueprint §31: no winner/loser channel claims under 50% attribution coverage.
      if (coverage === null || coverage < ATTRIBUTION_COVERAGE_THRESHOLDS.warning || !overall)
        return null
      const worst = current.sources
        .filter((r) => r.attributed && r.intents >= 10 && r.leadToCompletedRate !== null)
        .sort((a, b) => a.leadToCompletedRate! - b.leadToCompletedRate!)[0]
      if (!worst || worst.leadToCompletedRate! >= overall * 0.5) return null
      return {
        id: `SOURCE_QUALITY_GAP:${worst.channel}:${current.period.from}`,
        type: 'SOURCE_QUALITY_GAP',
        severity: 'warning',
        trust: coverage >= ATTRIBUTION_COVERAGE_THRESHOLDS.normal ? 'ATTRIBUTED' : 'DEGRADED',
        titleKey: 'insight.sourceQualityGap',
        params: {
          channel: worst.channel,
          rate: Math.round(worst.leadToCompletedRate! * 100),
          overall: Math.round(overall * 100),
        },
        magnitude: worst.leadToCompletedRate! / overall - 1,
        evidence: [
          {
            metricKey: 'lead_to_completed_rate',
            current: worst.leadToCompletedRate,
            comparison: overall,
            unit: 'ratio',
            note: 'channel_vs_workspace',
          },
          { metricKey: 'intents', current: worst.intents, comparison: null, unit: 'count' },
          {
            metricKey: 'revenue_attribution_coverage',
            current: coverage,
            comparison: null,
            unit: 'ratio',
          },
        ],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'channel', id: worst.channel }],
        nextView: 'sources',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'ATTRIBUTION_COVERAGE_LOW',
    requiredMetrics: ['revenue_attribution_coverage'],
    evaluate({ current, comparison }) {
      const m = current.metrics.revenue_attribution_coverage
      if (m.value === null || m.value >= ATTRIBUTION_COVERAGE_THRESHOLDS.normal) return null
      const unattributed = current.sources.find((r) => r.channel === UNATTRIBUTED_CHANNEL)
      return {
        id: `ATTRIBUTION_COVERAGE_LOW:${current.period.from}`,
        type: 'ATTRIBUTION_COVERAGE_LOW',
        severity: m.value < ATTRIBUTION_COVERAGE_THRESHOLDS.warning ? 'critical' : 'warning',
        trust: 'DERIVED',
        titleKey: 'insight.attributionCoverageLow',
        params: { percent: Math.round(m.value * 100) },
        magnitude: m.value,
        evidence: [
          {
            metricKey: 'revenue_attribution_coverage',
            current: m.value,
            comparison: comparison.metrics.revenue_attribution_coverage.value,
            unit: 'ratio',
          },
          {
            metricKey: 'unattributed_verified_revenue',
            current: unattributed?.verifiedRevenue ?? null,
            comparison: null,
            unit: 'money',
          },
        ],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'metric', id: 'attributed_verified_revenue' }],
        nextView: 'data-quality',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'CONNECTION_STALE',
    requiredMetrics: [],
    evaluate({ connections, now, current, comparison }) {
      const stale = connections.filter((c) => {
        const last = c.health.lastIncrementalSyncAt ?? c.health.lastWebhookAt
        return (
          isConnectionDegrading(c.health.status) ||
          !last ||
          now.getTime() - Date.parse(last) > STALE_AFTER_SECONDS * 1000
        )
      })
      if (stale.length === 0) return null
      return {
        id: `CONNECTION_STALE:${stale.map((c) => c.id).join(',')}`,
        type: 'CONNECTION_STALE',
        severity: stale.some(
          (c) => c.health.status === 'action_required' || c.health.status === 'disconnected',
        )
          ? 'critical'
          : 'warning',
        trust: 'VERIFIED',
        titleKey: 'insight.connectionStale',
        params: { connections: stale.map((c) => c.displayName).join(', '), count: stale.length },
        magnitude: null,
        evidence: stale.map((c) => ({
          metricKey: 'connection_health',
          current: null,
          comparison: null,
          unit: 'text' as const,
          note: `${c.displayName}: ${c.health.status}${c.health.lastIncrementalSyncAt ? ` @ ${c.health.lastIncrementalSyncAt}` : ''}`,
        })),
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: stale.map((c) => ({ kind: 'connection' as const, id: c.id })),
        nextView: 'integrations',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'SCHEMA_MAPPING_BROKEN',
    requiredMetrics: [],
    evaluate({ issues, current, comparison }) {
      const broken = issues.filter((i) => i.section === 'schema_drift' || i.section === 'mapping')
      if (broken.length === 0) return null
      return {
        id: `SCHEMA_MAPPING_BROKEN:${broken.length}`,
        type: 'SCHEMA_MAPPING_BROKEN',
        severity: broken.some((i) => i.severity === 'critical' || i.severity === 'high')
          ? 'critical'
          : 'warning',
        trust: 'VERIFIED',
        titleKey: 'insight.schemaMappingBroken',
        params: { count: broken.length },
        magnitude: null,
        evidence: broken.slice(0, 5).map((i) => ({
          metricKey: i.affectedMetrics[0] ?? 'mapping',
          current: null,
          comparison: null,
          unit: 'text' as const,
          note: `${i.messageKey}:${Object.values(i.messageParams).join('/')}`,
        })),
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [
          ...new Set(broken.map((i) => i.connectionId).filter((c): c is string => !!c)),
        ].map((id) => ({ kind: 'connection' as const, id })),
        nextView: 'data-quality',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'UNMATCHED_PAYMENT_SPIKE',
    requiredMetrics: ['verified_paid_revenue'],
    evaluate({ current, comparison }) {
      const a = current.unmatchedPaymentCount
      const b = comparison.unmatchedPaymentCount
      if (a < 5 || a < b * 2) return null
      return {
        id: `UNMATCHED_PAYMENT_SPIKE:${current.period.from}`,
        type: 'UNMATCHED_PAYMENT_SPIKE',
        severity: 'warning',
        trust: 'VERIFIED',
        titleKey: 'insight.unmatchedPaymentSpike',
        params: { count: a },
        magnitude: change(a, b),
        evidence: [{ metricKey: 'unmatched_payments', current: a, comparison: b, unit: 'count' }],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [{ kind: 'metric', id: 'attributed_verified_revenue' }],
        nextView: 'data-quality',
        calculationVersion: RULES_VERSION,
      }
    },
  },
  {
    key: 'CROSS_SOURCE_CONFLICT_SPIKE',
    requiredMetrics: [],
    evaluate({ current, comparison }) {
      const inPeriod = (a: Analysis) =>
        a.resolution.conflicts
          .filter((c) => c.concept === 'outcome_state')
          .filter((c) => {
            const o = a.resolution.outcomes.find((x) => x.cluster.id === c.canonicalEntityId)
            return o && o.cluster.occurredAt >= a.period.from && o.cluster.occurredAt < a.period.to
          }).length
      const x = inPeriod(current)
      const y = inPeriod(comparison)
      if (x < 5 || x < y * 2) return null
      return {
        id: `CROSS_SOURCE_CONFLICT_SPIKE:${current.period.from}`,
        type: 'CROSS_SOURCE_CONFLICT_SPIKE',
        severity: 'warning',
        trust: 'VERIFIED',
        titleKey: 'insight.conflictSpike',
        params: { count: x },
        magnitude: change(x, y),
        evidence: [
          { metricKey: 'cross_source_conflicts', current: x, comparison: y, unit: 'count' },
        ],
        period: current.period,
        comparisonPeriod: comparison.period,
        affected: [],
        nextView: 'data-quality',
        calculationVersion: RULES_VERSION,
      }
    },
  },
]

const SEVERITY_RANK: Record<InsightSeverity, number> = { critical: 0, warning: 1, info: 2 }

export function evaluateInsights(
  ctx: InsightContext,
  rules: readonly InsightRule[] = INSIGHT_RULES,
): Insight[] {
  return rules
    .map((rule) => rule.evaluate(ctx))
    .filter((i): i is Insight => i !== null)
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
}

const INVESTIGATION_CONFIDENCE_BY_TRUST: Record<TrustClass, InvestigationConfidence> = {
  VERIFIED: 'high',
  OBSERVED: 'high',
  ATTRIBUTED: 'medium',
  DERIVED: 'medium',
  ESTIMATED: 'low',
  DEGRADED: 'low',
  UNAVAILABLE: 'low',
}

const INVESTIGATION_RECOMMENDATION: Record<
  Insight['nextView'],
  Investigation['recommendations'][number]
> = {
  funnel: 'inspect_funnel',
  sources: 'inspect_sources',
  revenue: 'inspect_revenue',
  'data-quality': 'inspect_data_quality',
  integrations: 'inspect_integrations',
}

function businessMetricSeries(
  analysis: Analysis,
  metricKey: MetricKey | null,
  channel?: string,
): CorrelationPoint[] {
  if (!metricKey || analysis.metrics[metricKey].availability === 'unavailable') return []
  if (metricKey === 'refunded_revenue')
    return analysis.revenue.daily.map((point) => ({ at: point.date, value: point.refunded }))
  if (metricKey === 'net_verified_revenue')
    return analysis.revenue.daily.map((point) => ({
      at: point.date,
      value: point.verifiedPaid - point.refunded,
    }))
  if (metricKey === 'verified_paid_revenue' && channel === undefined)
    return analysis.revenue.daily.map((point) => ({ at: point.date, value: point.verifiedPaid }))

  const byDay = new Map<string, Analysis['sourceDaily']>()
  for (const row of analysis.sourceDaily) {
    if (channel !== undefined && row.channel !== channel) continue
    byDay.set(row.date, [...(byDay.get(row.date) ?? []), row])
  }
  return [...byDay]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([at, rows]) => {
      const intents = rows.reduce((sum, row) => sum + row.intents, 0)
      const committed = rows.reduce((sum, row) => sum + row.committed, 0)
      const completed = rows.reduce((sum, row) => sum + row.completed, 0)
      const verifiedRevenue = rows.reduce((sum, row) => sum + (row.verifiedRevenue ?? 0), 0)
      const value: number | null =
        metricKey === 'sessions'
          ? rows.some((row) => row.sessions !== null)
            ? rows.reduce((sum, row) => sum + (row.sessions ?? 0), 0)
            : null
          : metricKey === 'new_intents'
            ? intents
            : metricKey === 'committed_outcomes'
              ? committed
              : metricKey === 'completed_outcomes'
                ? completed
                : metricKey === 'verified_paid_revenue'
                  ? verifiedRevenue
                  : metricKey === 'attributed_verified_revenue'
                    ? rows
                        .filter((row) => row.attributed)
                        .reduce((sum, row) => sum + (row.verifiedRevenue ?? 0), 0)
                    : metricKey === 'lead_to_committed_rate'
                      ? intents > 0
                        ? committed / intents
                        : null
                      : metricKey === 'committed_to_completed_rate'
                        ? committed > 0
                          ? completed / committed
                          : null
                        : metricKey === 'lead_to_completed_rate'
                          ? intents > 0
                            ? completed / intents
                            : null
                          : metricKey === 'avg_verified_revenue_per_completed'
                            ? completed > 0
                              ? verifiedRevenue / completed
                              : null
                            : null
      return value === null || !Number.isFinite(value) ? [] : [{ at, value }]
    })
}

/** Builds an inspectable investigation from deterministic semantic outputs. */
export function buildInvestigation(input: {
  id: string
  workspaceId: string
  insight: Insight
  current: Analysis
  records: readonly CanonicalRecord[]
  graphEdges: readonly BusinessGraphEdge[]
  createdBy: string
  now: Date
}): Investigation {
  const { insight, current } = input
  const knownMetric = (key: string): MetricKey | null =>
    Object.prototype.hasOwnProperty.call(current.metrics, key) ? (key as MetricKey) : null
  const primaryMetricKey =
    insight.evidence.map((item) => knownMetric(item.metricKey)).find((key) => key !== null) ?? null

  const metricEvidence: Investigation['evidence'] = insight.evidence.map((item) => {
    const key = knownMetric(item.metricKey)
    const result = key ? current.metrics[key] : undefined
    return {
      kind: 'metric' as const,
      metricKey: item.metricKey,
      current: item.current,
      comparison: item.comparison,
      unit: item.unit,
      trust: result?.trust ?? insight.trust,
      provenance: result?.provenance ?? [],
      ...(item.note ? { note: item.note } : {}),
    }
  })

  const relevantConnections = new Set<string>(
    insight.affected.filter((item) => item.kind === 'connection').map((item) => item.id),
  )
  for (const evidence of metricEvidence) {
    if (evidence.kind !== 'metric') continue
    for (const provenance of evidence.provenance) relevantConnections.add(provenance.connectionId)
  }

  const recordsById = new Map(input.records.map((record) => [record.id, record]))
  const graphEvidence: Investigation['evidence'] = input.graphEdges
    .filter((edge) => {
      const from = recordsById.get(edge.fromRecordId)
      const to = recordsById.get(edge.toRecordId)
      return (
        (edge.sourceConnectionId !== null && relevantConnections.has(edge.sourceConnectionId)) ||
        (from !== undefined && relevantConnections.has(from.connectionId)) ||
        (to !== undefined && relevantConnections.has(to.connectionId))
      )
    })
    .sort(
      (a, b) =>
        b.validFrom.localeCompare(a.validFrom) ||
        a.fromRecordId.localeCompare(b.fromRecordId) ||
        a.toRecordId.localeCompare(b.toRecordId),
    )
    .slice(0, 20)
    .map((edge) => ({
      kind: 'graph_edge' as const,
      fromRecordId: edge.fromRecordId,
      toRecordId: edge.toRecordId,
      relationType: edge.relationType,
      sourceConnectionId: edge.sourceConnectionId,
      attributionMethod: edge.attributionMethod,
      confidence: edge.confidence,
      validFrom: edge.validFrom,
    }))

  const operationalRecords = input.records
    .filter(
      (record) =>
        record.canonicalType === 'operational_signal' &&
        !record.deleted &&
        record.occurredAt < insight.period.to &&
        (record.attributes.endedAt ?? record.occurredAt) >= insight.period.from &&
        record.attributes.kind !== undefined &&
        record.attributes.signalKey !== undefined &&
        record.attributes.unit !== undefined,
    )
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id))

  const signalGroups = new Map<string, CanonicalRecord[]>()
  for (const record of operationalRecords) {
    const key = record.attributes.signalKey!
    signalGroups.set(key, [...(signalGroups.get(key) ?? []), record])
  }

  // Keep one inspectable representative per candidate in the persisted evidence pack. The full
  // canonical series remains in storage and is used below for the statistical calculation.
  const representativeRecords = [...signalGroups.values()]
    .map((records) => records[0]!)
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id))
    .slice(0, 20)

  const operationalEvidence: Array<
    Extract<Investigation['evidence'][number], { kind: 'operational_signal' }>
  > = representativeRecords.map((record) => ({
    kind: 'operational_signal' as const,
    recordId: record.id,
    connectionId: record.connectionId,
    signalKind: record.attributes.kind!,
    signalKey: record.attributes.signalKey!,
    unit: record.attributes.unit!,
    value: record.attributes.value ?? null,
    baselineValue: record.attributes.baselineValue ?? null,
    changeRatio: record.attributes.changeRatio ?? null,
    service: record.attributes.service ?? null,
    environment: record.attributes.environment ?? null,
    deploymentVersion: record.attributes.deploymentVersion ?? null,
    severity: record.attributes.severity ?? null,
    occurredAt: record.occurredAt,
    endedAt: record.attributes.endedAt ?? null,
  }))

  const evidence = [...metricEvidence, ...graphEvidence, ...operationalEvidence]
  const operationalStart = metricEvidence.length + graphEvidence.length
  const operationalEvidenceIndex = new Map(
    operationalEvidence.map((item, index) => [item.signalKey, operationalStart + index]),
  )

  const affectedChannel = insight.affected.find((item) => item.kind === 'channel')?.id
  const businessSeries = businessMetricSeries(current, primaryMetricKey, affectedChannel)

  const hypotheses: Investigation['hypotheses'] = [...signalGroups.entries()]
    .flatMap(([signalKey, records]) => {
      const evidenceIndex = operationalEvidenceIndex.get(signalKey)
      if (evidenceIndex === undefined) return []
      const representative = records[0]!
      const attributes = representative.attributes
      const temporalScore =
        Math.round(
          Math.min(
            0.9,
            0.25 +
              (attributes.changeRatio !== undefined ? 0.25 : 0) +
              (attributes.value !== undefined && attributes.baselineValue !== undefined
                ? 0.15
                : 0) +
              (attributes.severity === 'critical'
                ? 0.15
                : attributes.severity === 'warning'
                  ? 0.08
                  : 0) +
              (attributes.service !== undefined ? 0.05 : 0) +
              (attributes.deploymentVersion !== undefined ? 0.05 : 0),
          ) * 100,
        ) / 100

      const correlation =
        businessSeries.length > 0 && records.some((record) => record.attributes.kind === 'metric')
          ? correlateDailySeries(
              businessSeries,
              records.flatMap((record) =>
                record.attributes.value === undefined
                  ? []
                  : [{ at: record.occurredAt, value: record.attributes.value }],
              ),
            )
          : null
      const statistical = correlation !== null && Math.abs(correlation.coefficient) >= 0.4
      const evidenceScore =
        Math.round(
          Math.max(temporalScore, correlation ? correlationEvidenceScore(correlation) : 0) * 100,
        ) / 100
      const confidence: InvestigationConfidence =
        statistical && Math.abs(correlation!.coefficient) >= 0.8 && correlation!.sampleSize >= 14
          ? 'high'
          : (statistical && Math.abs(correlation!.coefficient) >= 0.6) || evidenceScore >= 0.65
            ? 'medium'
            : 'low'

      return [
        {
          key: `technical_signal_in_window:${signalKey}`,
          interpretation: statistical
            ? ('statistical_correlation' as const)
            : ('temporal_correlation' as const),
          confidence,
          evidenceScore,
          evidenceStrength:
            evidenceScore >= 0.8
              ? ('strong' as const)
              : evidenceScore >= 0.55
                ? ('moderate' as const)
                : ('weak' as const),
          ...(correlation
            ? {
                correlationCoefficient: Math.round(correlation.coefficient * 10_000) / 10_000,
                sampleSize: correlation.sampleSize,
              }
            : {}),
          evidenceIndexes: [...(metricEvidence.length > 0 ? [0] : []), evidenceIndex],
        },
      ]
    })
    .sort(
      (a, b) =>
        (b.evidenceScore ?? 0) - (a.evidenceScore ?? 0) ||
        (b.sampleSize ?? 0) - (a.sampleSize ?? 0) ||
        a.key.localeCompare(b.key),
    )
    .map((hypothesis, index) => ({ ...hypothesis, rank: index + 1 }))

  const primary = primaryMetricKey ? current.metrics[primaryMetricKey] : undefined
  const firstEvidence = insight.evidence[0]
  const observedDelta =
    primary?.unit === 'money' &&
    firstEvidence?.current !== null &&
    firstEvidence?.current !== undefined &&
    firstEvidence?.comparison !== null &&
    firstEvidence?.comparison !== undefined
      ? firstEvidence.current - firstEvidence.comparison
      : null
  const createdAt = input.now.toISOString()

  return {
    id: input.id,
    workspaceId: input.workspaceId,
    trigger: { kind: 'insight', id: insight.id, type: insight.type },
    titleKey: insight.titleKey,
    status: 'open',
    period: insight.period,
    comparisonPeriod: insight.comparisonPeriod,
    primaryMetricKey,
    evidence,
    // A shared time window is a candidate correlation only, never proof of causality.
    hypotheses,
    confidence: INVESTIGATION_CONFIDENCE_BY_TRUST[insight.trust],
    estimatedImpact:
      observedDelta === null || !primary
        ? null
        : {
            metricKey: primary.key,
            unit: primary.unit,
            min: observedDelta,
            max: observedDelta,
            ...(primary.currency ? { currency: primary.currency } : {}),
            method: 'observed_delta',
          },
    recommendations: [
      INVESTIGATION_RECOMMENDATION[insight.nextView],
      ...(operationalEvidence.length > 0 && insight.nextView !== 'integrations'
        ? (['inspect_integrations'] as const)
        : []),
    ],
    createdBy: input.createdBy,
    createdAt,
    updatedAt: createdAt,
  }
}
