import type { ErrorCode } from './errors'

export const DATA_QUALITY_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const
export type DataQualitySeverity = (typeof DATA_QUALITY_SEVERITIES)[number]

export const DATA_QUALITY_SECTIONS = [
  'connection_health',
  'freshness',
  'mapping',
  'attribution_coverage',
  'unmatched_entities',
  'duplicate_entities',
  'cross_source_conflicts',
  'missing_revenue',
  'invalid_currency',
  'schema_drift',
  'sync_failures',
] as const
export type DataQualitySection = (typeof DATA_QUALITY_SECTIONS)[number]

/** Blueprint §50: every issue states impact, affected metric, timing, source and remedy. */
export type DataQualityIssue = {
  id: string
  workspaceId: string
  section: DataQualitySection
  code: ErrorCode
  severity: DataQualitySeverity
  connectionId?: string
  affectedMetrics: string[]
  /** i18n message key + params; UI resolves wording. */
  messageKey: string
  messageParams: Record<string, string | number>
  recommendedActionKey: string
  firstSeenAt: string
  lastSeenAt: string
  occurrences: number
}

/** Deterministic key used to upsert the same issue instead of duplicating it. */
export function dataQualityIssueKey(
  issue: Pick<DataQualityIssue, 'workspaceId' | 'code' | 'connectionId' | 'messageParams'>,
): string {
  const params = Object.entries(issue.messageParams)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  return `${issue.workspaceId}|${issue.code}|${issue.connectionId ?? '-'}|${params}`
}
