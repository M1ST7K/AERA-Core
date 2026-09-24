import type {
  ConnectionDto,
  DataQualityDto,
  DataQualityIssueDto,
  InsightDto,
  MetricDto,
  SourceRowDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import {
  coverageLevel,
  type CanonicalRecord,
  type Connection,
  type DataQualityIssue,
  type MetricResult,
  type Workspace,
  type WorkspaceRole,
} from '@aera/domain'
import { STALE_AFTER_SECONDS, type SourceRow } from '@aera/metrics'
import type { WorkspaceAnalysis } from '@aera/semantic-layer'

/**
 * Mapping from internal analysis objects to public DTOs. Only whitelisted fields cross the
 * boundary: no credentials, raw payloads, identifiers or customer attributes.
 */

export function workspaceSummary(workspace: Workspace, role: WorkspaceRole): WorkspaceSummaryDto {
  return {
    id: workspace.id,
    name: workspace.name,
    role,
    isDemo: workspace.isDemo,
    baseCurrency: workspace.baseCurrency,
    timezone: workspace.timezone,
    locale: workspace.locale,
    expectedBusinessSources: workspace.expectedBusinessSources ?? null,
    maxBusinessSources: workspace.entitlements.maxBusinessConnections,
  }
}

function relativeChange(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null || previous === 0) return null
  return (current - previous) / Math.abs(previous)
}

export function metricDto(current: MetricResult, comparison: MetricResult | undefined): MetricDto {
  const comparisonValue = comparison?.value ?? null
  const dto: MetricDto = {
    key: current.key,
    unit: current.unit,
    value: current.value,
    comparisonValue,
    change: relativeChange(current.value, comparisonValue),
    trust: current.trust,
    availability: current.availability,
    provenance: current.provenance,
    dataFreshnessSeconds: current.dataFreshnessSeconds,
    calculatedAt: current.calculatedAt,
    calculationVersion: current.calculationVersion,
  }
  if (current.currency !== undefined) dto.currency = current.currency
  if (current.revenueType !== undefined) dto.revenueType = current.revenueType
  if (current.unavailableReason !== undefined) dto.unavailableReason = current.unavailableReason
  if (current.coverage !== undefined) dto.coverage = current.coverage
  return dto
}

export function metricsDto(analysis: WorkspaceAnalysis, keys: readonly string[]): MetricDto[] {
  const current = analysis.current.metrics as Record<string, MetricResult>
  const comparison = analysis.comparison.metrics as Record<string, MetricResult>
  return keys.flatMap((key) => {
    const metric = current[key]
    return metric ? [metricDto(metric, comparison[key])] : []
  })
}

function lastSyncOf(connection: Connection): string | null {
  const h = connection.health
  const candidates = [h.lastIncrementalSyncAt, h.lastWebhookAt, h.lastApiSuccessAt].filter(
    (v): v is string => v !== undefined,
  )
  return candidates.sort().at(-1) ?? null
}

export function connectionDto(
  connection: Connection,
  records: readonly CanonicalRecord[],
  now: Date,
): ConnectionDto {
  const lastSyncAt = lastSyncOf(connection)
  const freshnessSeconds =
    lastSyncAt === null
      ? null
      : Math.max(0, Math.round((now.getTime() - Date.parse(lastSyncAt)) / 1000))
  return {
    id: connection.id,
    kind: connection.kind,
    position: connection.position,
    providerKey: connection.providerKey,
    displayName: connection.displayName,
    accountDescriptor: connection.accountDescriptor,
    category: connection.category,
    capabilities: connection.capabilities,
    status: connection.health.status,
    lastSyncAt,
    lastWebhookAt: connection.health.lastWebhookAt ?? null,
    freshnessSeconds,
    stale: freshnessSeconds !== null && freshnessSeconds > STALE_AFTER_SECONDS,
    errorCount: connection.health.errorCount,
    lastErrorCode: connection.health.lastErrorCode ?? null,
    recordCount: records.filter((r) => r.connectionId === connection.id && !r.deleted).length,
  }
}

export function sourceRowDto(row: SourceRow): SourceRowDto {
  return {
    channel: row.channel,
    attributed: row.attributed,
    sessions: row.sessions,
    intents: row.intents,
    committed: row.committed,
    completed: row.completed,
    verifiedRevenue: row.verifiedRevenue,
    leadToCompletedRate: row.leadToCompletedRate,
    revenuePerCompleted: row.revenuePerCompleted,
  }
}

export function insightDtos(analysis: WorkspaceAnalysis): InsightDto[] {
  return analysis.insights.map((insight) => ({
    id: insight.id,
    type: insight.type,
    severity: insight.severity,
    trust: insight.trust,
    titleKey: insight.titleKey,
    params: insight.params,
    magnitude: insight.magnitude,
    evidence: insight.evidence,
    period: insight.period,
    comparisonPeriod: insight.comparisonPeriod,
    affected: insight.affected,
    nextView: insight.nextView,
  }))
}

function issueDto(issue: DataQualityIssue): DataQualityIssueDto {
  return {
    id: issue.id,
    section: issue.section,
    code: issue.code,
    severity: issue.severity,
    connectionId: issue.connectionId ?? null,
    affectedMetrics: issue.affectedMetrics,
    messageKey: issue.messageKey,
    messageParams: issue.messageParams,
    recommendedActionKey: issue.recommendedActionKey,
    firstSeenAt: issue.firstSeenAt,
    lastSeenAt: issue.lastSeenAt,
    occurrences: issue.occurrences,
  }
}

export function dataQualityDto(analysis: WorkspaceAnalysis): DataQualityDto {
  const coverage = analysis.current.metrics.revenue_attribution_coverage.value
  return {
    issues: analysis.dataQuality.issues.map(issueDto),
    bySeverity: analysis.dataQuality.bySeverity,
    attributionCoverage: { value: coverage, level: coverageLevel(coverage) },
  }
}
