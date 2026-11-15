import type {
  ConnectionDetailDto,
  ConnectionDto,
  DataQualityDto,
  DataQualityIssueDto,
  InsightDto,
  KpiDto,
  MetricDto,
  RestResourceDto,
  SourceRowDto,
  SyncJobDto,
  SyncUiState,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import {
  coverageLevel,
  workspacePermissionsForRole,
  type CanonicalRecord,
  type Connection,
  type DataQualityIssue,
  type MetricResult,
  type SyncJob,
  type Workspace,
  type WorkspaceRole,
} from '@aera/domain'
import { isOAuthOnly, presetById } from '@aera/connector-presets'
import { REST_CONNECTOR_KEY } from '@aera/connector-rest'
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
    status: workspace.status ?? 'active',
    role,
    permissions: [...workspacePermissionsForRole(role)],
    isDemo: workspace.isDemo,
    baseCurrency: workspace.baseCurrency,
    timezone: workspace.timezone,
    locale: workspace.locale,
    expectedBusinessSources: workspace.expectedBusinessSources ?? null,
    maxBusinessSources: workspace.entitlements.maxBusinessConnections,
    industry: workspace.industry ?? null,
    reportingPeriod: workspace.reportingPeriod ?? null,
    reconciliationThresholdPercent: workspace.reconciliationThresholdPercent ?? null,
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

const FLAT_EPSILON = 1e-9

export function kpiDto(current: MetricResult, comparison: MetricResult | undefined): KpiDto {
  const base = metricDto(current, comparison)
  const comparisonValue = base.comparisonValue
  const raw = base.value === null || comparisonValue === null ? null : base.value - comparisonValue
  const delta = raw !== null && Math.abs(raw) < FLAT_EPSILON ? 0 : raw
  return {
    ...base,
    delta,
    direction: delta === null ? null : delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat',
    comparisonAvailability:
      comparison === undefined || comparisonValue === null
        ? 'unavailable'
        : comparison.availability,
  }
}

export function kpisDto(analysis: WorkspaceAnalysis, keys: readonly string[]): KpiDto[] {
  const current = analysis.current.metrics as Record<string, MetricResult>
  const comparison = analysis.comparison.metrics as Record<string, MetricResult>
  return keys.flatMap((key) => {
    const metric = current[key]
    return metric ? [kpiDto(metric, comparison[key])] : []
  })
}

function lastSyncOf(connection: Connection): string | null {
  const h = connection.health
  const candidates = [h.lastIncrementalSyncAt, h.lastWebhookAt, h.lastApiSuccessAt].filter(
    (v): v is string => v !== undefined,
  )
  return candidates.sort().at(-1) ?? null
}

export function syncJobDto(job: SyncJob): SyncJobDto {
  return {
    id: job.id,
    kind: job.kind,
    state: job.state,
    recordsFetched: job.recordsFetched,
    recordsNormalized: job.recordsNormalized,
    duplicates: job.duplicates,
    warnings: job.warnings,
    retryCount: job.retryCount,
    nextRetryAt: job.nextRetryAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    errorCode: job.errorCode,
  }
}

const JOB_UI_STATE: Record<SyncJob['state'], SyncUiState | null> = {
  queued: 'queued',
  running: 'syncing',
  rate_limited: 'rate_limited',
  auth_required: 'action_required',
  mapping_required: 'mapping_required',
  failed: 'failed',
  dead_lettered: 'failed',
  partial: 'partial',
  succeeded: null,
  cancelled: null,
}

export function syncUiState(
  connection: Connection,
  latest: SyncJob | undefined,
  stale: boolean,
): SyncUiState {
  const fromJob = latest ? JOB_UI_STATE[latest.state] : null
  if (fromJob) return fromJob
  if (connection.health.status === 'action_required') return 'action_required'
  if (connection.health.status === 'rate_limited') return 'rate_limited'
  return stale ? 'stale' : 'succeeded'
}

/** Latest job per connection; the scheduler's jobs are included, so the state is current. */
export function latestJobs(jobs: readonly SyncJob[]): Map<string, SyncJob> {
  const latest = new Map<string, SyncJob>()
  for (const job of jobs) {
    const current = latest.get(job.connectionId)
    if (!current || job.startedAt >= current.startedAt) latest.set(job.connectionId, job)
  }
  return latest
}

type StoredResource = RestResourceDto

function resourcesOf(connection: Connection): StoredResource[] {
  const resources = connection.config?.['resources']
  return Array.isArray(resources) ? (resources as StoredResource[]) : []
}

export function connectionDto(
  connection: Connection,
  records: readonly CanonicalRecord[] | number,
  now: Date,
  latestJob?: SyncJob,
): ConnectionDto {
  const lastSyncAt = lastSyncOf(connection)
  const freshnessSeconds =
    lastSyncAt === null
      ? null
      : Math.max(0, Math.round((now.getTime() - Date.parse(lastSyncAt)) / 1000))
  const stale = freshnessSeconds !== null && freshnessSeconds > STALE_AFTER_SECONDS
  return {
    id: connection.id,
    kind: connection.kind,
    position: connection.position,
    providerKey: connection.providerKey,
    // Legacy Label connections were misleadingly named WhatsApp-only although
    // their OAuth grant can carry supported channels beyond WhatsApp. Normalize
    // presentation, not the stored audited connection identity.
    displayName: connection.providerKey === 'wazzup_label' &&
      connection.displayName === 'Wazzup Label · WhatsApp'
      ? 'Wazzup'
      : connection.displayName,
    accountDescriptor: connection.accountDescriptor,
    category: connection.category,
    capabilities: connection.capabilities,
    status: connection.health.status,
    lastSyncAt,
    lastWebhookAt: connection.health.lastWebhookAt ?? null,
    freshnessSeconds,
    stale,
    errorCount: connection.health.errorCount,
    lastErrorCode: connection.health.lastErrorCode ?? null,
    recordCount: typeof records === 'number'
      ? records
      : records.filter((r) => r.connectionId === connection.id && !r.deleted).length,
    syncState: syncUiState(connection, latestJob, stale),
    lastJob: latestJob ? syncJobDto(latestJob) : null,
    resources: resourcesOf(connection).map((r) => ({ key: r.key, entityType: r.entityType })),
    reconnect: reconnectOf(connection),
  }
}

/** Catalog REST sources renew access in place; custom and native sources are added anew. */
function reconnectOf(connection: Connection): NonNullable<ConnectionDto['reconnect']> | null {
  const config = connection.config
  if (connection.providerKey !== REST_CONNECTOR_KEY || !config) return null
  const template = typeof config['template'] === 'string' ? config['template'] : null
  const preset = template ? presetById(template) : undefined
  // Without account values in the request another account's grant would look the same.
  if (!template || !preset || preset.method !== 'api' || !preset.account?.length) return null
  const auth = (config['auth'] ?? {}) as { kind?: string }
  if (auth.kind === 'oauth2') return { method: 'oauth', provider: template }
  return isOAuthOnly(preset) ? null : { method: 'key', provider: template }
}

/** Non-secret description of a user-configured source. Static header values are withheld. */
export function sourceDescription(connection: Connection): ConnectionDetailDto['source'] {
  const config = connection.config
  if (!config || typeof config['baseUrl'] !== 'string') return null
  const auth = (config['auth'] ?? {}) as { kind?: string; headerName?: string }
  return {
    baseUrl: config['baseUrl'],
    authKind: (auth.kind ?? 'bearer') as NonNullable<ConnectionDetailDto['source']>['authKind'],
    headerName: auth.headerName ?? null,
    template: typeof config['template'] === 'string' ? config['template'] : null,
    staticHeaderNames: Object.keys((config['staticHeaders'] ?? {}) as Record<string, string>),
    resources: resourcesOf(connection),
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

export function issueDto(issue: DataQualityIssue): DataQualityIssueDto {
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
