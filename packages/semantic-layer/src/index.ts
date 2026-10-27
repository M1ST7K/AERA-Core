import { attribute } from '@aera/attribution'
import {
  buildDataQualityReport,
  degradedMetricKeys,
  withAvailableCapabilities,
  type DataQualityReport,
} from '@aera/data-quality'
import {
  isTimeZone,
  policyFromSuggestions,
  suggestAuthority,
  type Connection,
  type CanonicalRecord,
  type InsightEvidenceProjection,
  type MetricResult,
  type Period,
  type RevenueTruth,
  type SourceAuthorityPolicy,
  type Workspace,
} from '@aera/domain'
import { buildIdentityGraph } from '@aera/identity'
import type { WorkspaceRepository } from '@aera/ingestion'
import { evaluateInsights, type Insight } from '@aera/insights'
import {
  analyze,
  businessPeriod,
  DEFAULT_RECONCILIATION_THRESHOLD_PERCENT,
  latestMatureReconciliation,
  reconcileSources,
  type Analysis,
  type AnalysisInput,
  type MetricKey,
  type SourceReconciliation,
} from '@aera/metrics'
import {
  dimensionFilterActive,
  restrictForDimensions,
  type AnalyticsDimensionFilter,
  type DimensionLimitation,
} from './dimensions'
import { projectInsightEvidenceMap } from './evidence'
import { calculateRevenueTruth } from './revenue-truth'

export { projectInsightEvidence, projectInsightEvidenceMap } from './evidence'
export { calculateRevenueTruth } from './revenue-truth'
export { explainMetric, type MetricExplanation } from './explain'
export {
  pinnedKpiKeys,
  resolveKpis,
  resolveUserKpis,
  structurallyUnavailable,
  type KpiDropReason,
  type ResolvedKpis,
} from './kpi-preference'
export {
  dimensionFilterActive,
  restrictForDimensions,
  type AnalyticsDimensionFilter,
  type DimensionLimitation,
} from './dimensions'
export { insightFingerprint, isMaterialTrustedActionable, rankInsights } from '@aera/insights'

export type WorkspaceAnalysis = {
  workspace: Workspace
  connections: Connection[]
  policy: SourceAuthorityPolicy
  current: Analysis
  comparison: Analysis
  dataQuality: DataQualityReport
  revenueTruth: RevenueTruth
  insights: Insight[]
  insightEvidence: Record<string, InsightEvidenceProjection[]>
  /** Empty when the request did not filter. Present codes explain an empty or narrowed slice. */
  limitations: DimensionLimitation[]
  /** Canonical rows the metrics were computed from, after disconnected sources and dimension filters. */
  scopedRecords: CanonicalRecord[]
  /** The inputs both periods were analysed from, so an additive metric can be checked against its rows. */
  input: AnalysisInput
  /** Latest mature business-period reconciliation behind the reconciliation insight; null if filtered or none. */
  reconciliation: SourceReconciliation | null
}

function reconciliationInput(
  workspace: Workspace,
  connections: Connection[],
  records: CanonicalRecord[],
  now: Date,
) {
  return {
    reportingPeriod: workspace.reportingPeriod ?? 'calendar_month',
    timezone: isTimeZone(workspace.timezone) ? workspace.timezone : 'UTC',
    baseCurrency: workspace.baseCurrency,
    connections,
    records,
    thresholdPercent:
      workspace.reconciliationThresholdPercent ?? DEFAULT_RECONCILIATION_THRESHOLD_PERCENT,
    now,
  }
}

/**
 * Cross-source reconciliation of one business period (`offset` periods before the current one,
 * in the workspace zone and reporting period). Disconnected sources take no part.
 */
export async function reconcileWorkspace(
  repo: WorkspaceRepository,
  options: { now: Date; offset: number },
): Promise<SourceReconciliation> {
  const [workspace, connections, records] = await Promise.all([
    repo.getWorkspace(),
    repo.listConnections(),
    repo.listRecords(),
  ])
  const active = connections.filter((c) => c.health.status !== 'disconnected')
  const ids = new Set(active.map((c) => c.id))
  const input = reconciliationInput(
    workspace,
    active,
    records.filter((r) => ids.has(r.connectionId)),
    options.now,
  )
  return reconcileSources({
    ...input,
    period: businessPeriod(input.reportingPeriod, input.timezone, options.now, options.offset),
  })
}

const DAY_MS = 86_400_000

/** Default period: last N full days ending now, compared with the preceding N days. */
export function defaultPeriods(now: Date, days = 30): { period: Period; comparison: Period } {
  const to = now.getTime()
  const from = to - days * DAY_MS
  return {
    period: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    comparison: {
      from: new Date(from - days * DAY_MS).toISOString(),
      to: new Date(from).toISOString(),
    },
  }
}

export async function resolvePolicy(
  repo: WorkspaceRepository,
  connections: Connection[],
): Promise<SourceAuthorityPolicy> {
  const stored = await repo.getAuthority()
  if (stored) return stored
  return policyFromSuggestions(repo.workspaceId, suggestAuthority(connections))
}

/**
 * Home KPIs are chosen from what the connected sources can support (blueprint §33): the
 * dashboard never shows a KPI slot whose data cannot exist for this workspace.
 */
export function selectHomeKpis(connections: readonly Connection[]): MetricKey[] {
  const active = connections.filter((c) => c.health.status !== 'disconnected')
  const has = (pick: (c: Connection) => boolean) => active.some(pick)
  const payments = has((c) => c.capabilities.payments && c.capabilities.verifiedRevenue)
  const outcomes = has(
    (c) => c.capabilities.opportunities || c.capabilities.bookings || c.capabilities.orders,
  )
  const intents = has(
    (c) => c.capabilities.leads || c.capabilities.opportunities || c.capabilities.bookings,
  )
  const sessions = has((c) => c.capabilities.webSessions)
  const expected = has((c) => c.capabilities.expectedValue)

  const picks: MetricKey[] = []
  if (payments) picks.push('verified_paid_revenue')
  else if (expected) picks.push('expected_revenue')
  if (outcomes) picks.push('completed_outcomes')
  if (intents && outcomes) picks.push('lead_to_completed_rate')
  if (sessions && payments) picks.push('revenue_attribution_coverage')
  else if (payments && outcomes) picks.push('avg_verified_revenue_per_completed')
  else if (outcomes) picks.push('cancellation_rate')
  if (picks.length < 4 && intents) picks.push('new_intents')
  if (picks.length < 4 && outcomes && !picks.includes('cancellation_rate'))
    picks.push('cancellation_rate')
  return picks.slice(0, 4)
}

/**
 * The semantic layer: the only path from canonical data to numbers shown to users or to the
 * future AI analyst (blueprint §43). Everything here is deterministic and provider-agnostic.
 */
export async function analyzeWorkspace(
  repo: WorkspaceRepository,
  options: {
    period: Period
    comparison: Period
    now: Date
    filters?: AnalyticsDimensionFilter
  },
): Promise<WorkspaceAnalysis> {
  const [workspace, allConnections, allRecords, linkRules, persistedIssues] = await Promise.all([
    repo.getWorkspace(),
    repo.listConnections(),
    repo.listRecords(),
    repo.listLinkRules(),
    repo.listDataQualityIssues(),
  ])
  // A deleted (disconnected) source is gone for the user: neither it nor the data it brought in
  // may show up in numbers, insights or data-quality checks.
  const removed = new Set(
    allConnections.filter((c) => c.health.status === 'disconnected').map((c) => c.id),
  )
  const activeConnections = withAvailableCapabilities(
    allConnections.filter((c) => !removed.has(c.id)),
    persistedIssues,
  )
  const activeRecords = allRecords.filter((r) => !removed.has(r.connectionId))
  const filtered =
    options.filters && dimensionFilterActive(options.filters)
      ? restrictForDimensions({
          connections: activeConnections,
          records: activeRecords,
          linkRules,
          now: options.now.toISOString(),
          filter: options.filters,
        })
      : null
  const connections = filtered?.connections ?? activeConnections
  const records = filtered?.records ?? activeRecords
  const limitations = filtered?.limitations ?? []
  const policy = await resolvePolicy(repo, connections)
  const graph = buildIdentityGraph(records, linkRules, options.now.toISOString())
  const attribution = attribute(graph)
  const input: AnalysisInput = {
    workspace,
    connections,
    policy,
    records,
    graph,
    attribution,
    degradedMetricKeys: degradedMetricKeys(persistedIssues),
    now: options.now,
  }
  const current = filtered?.conceal
    ? concealAnalysis(analyze(input, options.period))
    : analyze(input, options.period)
  const comparison = filtered?.conceal
    ? concealAnalysis(analyze(input, options.comparison))
    : analyze(input, options.comparison)
  const dataQuality = buildDataQualityReport(persistedIssues, {
    workspaceId: workspace.id,
    connections,
    analysis: current,
    now: options.now,
  })
  const revenueTruth = calculateRevenueTruth({ analysis: current, dataQuality })
  const reconciliation = filtered
    ? null
    : latestMatureReconciliation(
        reconciliationInput(workspace, activeConnections, activeRecords, options.now),
      )
  const insights = evaluateInsights({
    current,
    comparison,
    connections,
    issues: persistedIssues,
    now: options.now,
    reconciliation,
  })
  const insightEvidence = projectInsightEvidenceMap({ insights, analysis: current, dataQuality })
  return {
    workspace,
    connections,
    policy,
    current,
    comparison,
    dataQuality,
    revenueTruth,
    insights,
    insightEvidence,
    limitations,
    scopedRecords: records,
    input,
    reconciliation,
  }
}

/** A filter that cannot be answered must not surface zeros or the unfiltered company totals. */
function concealAnalysis(analysis: Analysis): Analysis {
  const metrics = { ...analysis.metrics }
  for (const key of Object.keys(metrics) as MetricKey[]) {
    const metric = metrics[key]
    metrics[key] = concealMetric(metric)
  }
  return {
    ...analysis,
    metrics,
    funnel: analysis.funnel.map((stage) => ({
      ...stage,
      value: null,
      conversionFromPrevious: null,
      trust: 'UNAVAILABLE',
    })),
    sources: [],
    revenue: { daily: [], byConnection: [], byProduct: [] },
    campaigns: [],
    cac: { ...analysis.cac, rows: [] },
  }
}

function concealMetric(metric: MetricResult): MetricResult {
  const next: MetricResult = {
    key: metric.key,
    unit: metric.unit,
    value: null,
    trust: 'UNAVAILABLE',
    availability: 'unavailable',
    unavailableReason: 'DIMENSION_UNAVAILABLE',
    provenance: metric.provenance,
    calculatedAt: metric.calculatedAt,
    calculationVersion: metric.calculationVersion,
    dataFreshnessSeconds: metric.dataFreshnessSeconds,
  }
  if (metric.currency !== undefined) next.currency = metric.currency
  if (metric.revenueType !== undefined) next.revenueType = metric.revenueType
  return next
}
