import type { DataQualityReport } from '@aera/data-quality'
import type { InsightEvidenceProjection } from '@aera/domain'
import type { Insight } from '@aera/insights'
import type { Analysis, MetricKey } from '@aera/metrics'

function metricFor(analysis: Analysis, key: string) {
  return analysis.metrics[key as MetricKey]
}

function sourcesFor(insight: Insight, analysis: Analysis, metricKey: string): string[] {
  const source = new Set<string>()
  const metric = metricFor(analysis, metricKey)
  for (const provenance of metric?.provenance ?? []) source.add(provenance.connectionId)
  for (const affected of insight.affected) {
    if (affected.kind === 'connection') source.add(affected.id)
    if (affected.kind === 'channel') source.add(`channel:${affected.id}`)
  }
  return [...source]
}

function issuesFor(insight: Insight, report: DataQualityReport, metricKey: string): string[] {
  const affectedConnections = new Set(
    insight.affected.filter((item) => item.kind === 'connection').map((item) => item.id),
  )
  return report.issues
    .filter(
      (issue) =>
        issue.affectedMetrics.includes(metricKey) ||
        (issue.connectionId !== undefined && affectedConnections.has(issue.connectionId)),
    )
    .map((issue) => issue.id)
}

/**
 * Expands the insight engine's compact evidence into the complete Revenue Control Evidence shape.
 * It does not recalculate metrics or ranking; every value comes from the existing insight/metric/DQ
 * authorities so the drawer can explain the same fact that triggered the insight.
 */
export function projectInsightEvidence(input: {
  insight: Insight
  analysis: Analysis
  dataQuality: DataQualityReport
}): InsightEvidenceProjection[] {
  return input.insight.evidence.map((evidence) => {
    const metric = metricFor(input.analysis, evidence.metricKey)
    const limitations = new Set<string>()
    if (evidence.note) limitations.add(evidence.note)
    if (metric?.unavailableReason) limitations.add(metric.unavailableReason)
    if (metric?.availability === 'degraded') limitations.add('METRIC_DEGRADED')

    const source = sourcesFor(input.insight, input.analysis, evidence.metricKey)
    if (source.length === 0) limitations.add('SOURCE_PROVENANCE_UNAVAILABLE')

    const delta =
      evidence.current === null || evidence.comparison === null
        ? null
        : evidence.current - evidence.comparison
    const coverage =
      metric?.coverage ?? (evidence.metricKey.endsWith('_coverage') ? evidence.current : null)

    return {
      metric: evidence.metricKey,
      unit: evidence.unit === 'text' ? null : evidence.unit,
      current: evidence.current,
      comparison: evidence.comparison,
      delta,
      period: input.insight.period,
      comparisonPeriod: input.insight.comparisonPeriod,
      source,
      trust: metric?.trust ?? input.insight.trust,
      freshnessSeconds: metric?.dataFreshnessSeconds ?? null,
      coverage,
      calculationVersion: metric?.calculationVersion ?? input.insight.calculationVersion,
      dataQualityIssues: issuesFor(input.insight, input.dataQuality, evidence.metricKey),
      limitations: [...limitations],
    }
  })
}

export function projectInsightEvidenceMap(input: {
  insights: readonly Insight[]
  analysis: Analysis
  dataQuality: DataQualityReport
}): Record<string, InsightEvidenceProjection[]> {
  return Object.fromEntries(
    input.insights.map((insight) => [
      insight.id,
      projectInsightEvidence({ insight, analysis: input.analysis, dataQuality: input.dataQuality }),
    ]),
  )
}
