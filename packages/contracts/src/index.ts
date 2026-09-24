import type {
  ConnectionCategory,
  ConnectionKind,
  ConnectionStatus,
  ConnectorCapabilities,
  CoverageLevel,
  DataQualitySection,
  DataQualitySeverity,
  MetricAvailability,
  MetricProvenance,
  MetricUnavailableReason,
  MetricUnit,
  Period,
  RevenueType,
  TrustClass,
  WorkspaceRole,
} from '@aera/domain'

/**
 * Public API contracts (blueprint §48). The desktop client only ever sees these shapes:
 * no provider payloads, no credentials, no canonical internals.
 */

export const API_VERSION = 'v1'

export type ApiErrorDto = {
  error: {
    code: string
    messageKey: string
    requestId: string
    /** Field-level validation codes, keyed by field name. */
    fields?: Record<string, string>
  }
}

export type WorkspaceSummaryDto = {
  id: string
  name: string
  role: WorkspaceRole
  isDemo: boolean
  baseCurrency: string
  timezone: string
  locale: string
  /** Onboarding plan (1..maxBusinessSources); null until chosen. */
  expectedBusinessSources: number | null
  maxBusinessSources: number
}

export type UserDto = { id: string; email: string | null; displayName: string }

export type MeDto = {
  user: UserDto
  workspaces: WorkspaceSummaryDto[]
}

export type AuthConfigDto = {
  registrationOpen: boolean
  /** Local development only; production never offers the demo workspace. */
  demoAvailable: boolean
}

export type RegisterDto = { email: string; password: string; displayName: string }
export type LoginDto = { email: string; password: string }
export type RefreshDto = { refreshToken: string }

/**
 * The refresh token is returned once per rotation. Desktop keeps it only in the OS credential
 * store (never localStorage); the access token lives in memory.
 */
export type AuthSessionDto = {
  accessToken: string
  accessExpiresAt: string
  refreshToken: string
  refreshExpiresAt: string
  user: UserDto
}

export type CreateWorkspaceDto = {
  name: string
  baseCurrency: string
  timezone: string
  expectedBusinessSources: number
}

export type UpdateWorkspaceDto = { name?: string; expectedBusinessSources?: number }

export type MetricDto = {
  key: string
  unit: MetricUnit
  /** null = unknown. Clients must never render it as 0. */
  value: number | null
  comparisonValue: number | null
  /** Relative change vs. comparison period; null when either side is unknown or comparison is 0. */
  change: number | null
  currency?: string
  revenueType?: RevenueType
  trust: TrustClass
  availability: MetricAvailability
  unavailableReason?: MetricUnavailableReason
  coverage?: number
  provenance: MetricProvenance[]
  dataFreshnessSeconds: number | null
  calculatedAt: string
  calculationVersion: number
}

export type ConnectionDto = {
  id: string
  kind: ConnectionKind
  position: number
  providerKey: string
  displayName: string
  accountDescriptor: string
  category: ConnectionCategory
  capabilities: ConnectorCapabilities
  status: ConnectionStatus
  lastSyncAt: string | null
  lastWebhookAt: string | null
  freshnessSeconds: number | null
  stale: boolean
  errorCount: number
  lastErrorCode: string | null
  recordCount: number
}

export type ConnectionsDto = {
  businessSlots: { used: number; max: number }
  connections: ConnectionDto[]
}

export type FunnelStageDto = {
  key: 'sessions' | 'intents' | 'committed' | 'completed' | 'paid'
  value: number | null
  conversionFromPrevious: number | null
  trust: TrustClass
}

export type SourceRowDto = {
  channel: string
  attributed: boolean
  sessions: number | null
  intents: number
  committed: number
  completed: number
  verifiedRevenue: number | null
  leadToCompletedRate: number | null
  revenuePerCompleted: number | null
}

export type InsightDto = {
  id: string
  type: string
  severity: 'critical' | 'warning' | 'info'
  trust: TrustClass
  titleKey: string
  params: Record<string, string | number>
  magnitude: number | null
  evidence: Array<{
    metricKey: string
    current: number | null
    comparison: number | null
    unit: MetricUnit | 'text'
    note?: string
  }>
  period: Period
  comparisonPeriod: Period
  affected: Array<{ kind: 'connection' | 'channel' | 'metric'; id: string }>
  nextView: 'funnel' | 'sources' | 'revenue' | 'data-quality' | 'integrations'
}

export type DataQualityIssueDto = {
  id: string
  section: DataQualitySection
  code: string
  severity: DataQualitySeverity
  connectionId: string | null
  affectedMetrics: string[]
  messageKey: string
  messageParams: Record<string, string | number>
  recommendedActionKey: string
  firstSeenAt: string
  lastSeenAt: string
  occurrences: number
}

export type DataQualityDto = {
  issues: DataQualityIssueDto[]
  bySeverity: Record<DataQualitySeverity, number>
  attributionCoverage: { value: number | null; level: CoverageLevel }
}

export type RevenueDto = {
  currency: string
  metrics: MetricDto[]
  daily: Array<{ date: string; verifiedPaid: number; refunded: number }>
  byConnection: Array<{ connectionId: string; verifiedPaid: number }>
  byProduct: Array<{ label: string; verifiedPaid: number }>
  conflicts: Array<{ concept: string; count: number }>
}

export type PeriodsDto = { period: Period; comparison: Period }

export type DashboardDto = PeriodsDto & {
  workspace: WorkspaceSummaryDto
  /** Up to four KPIs selected from what the connected sources can actually support. */
  kpis: MetricDto[]
  funnel: FunnelStageDto[]
  topSources: SourceRowDto[]
  insights: InsightDto[]
  connections: ConnectionDto[]
  dataQuality: { bySeverity: Record<DataQualitySeverity, number>; openIssues: number }
  generatedAt: string
}

export type FunnelDto = PeriodsDto & { stages: FunnelStageDto[]; metrics: MetricDto[] }
export type SourcesDto = PeriodsDto & { rows: SourceRowDto[]; coverage: MetricDto }
export type InsightsDto = PeriodsDto & { insights: InsightDto[] }

export type TrackingBatchDto = { siteKey: string; events: unknown[] }
export type TrackingAcceptedDto = { accepted: number; rejected: number }

export type HealthDto = { status: 'ok'; version: string; uptimeSeconds: number }
