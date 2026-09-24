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
}

export type MeDto = {
  user: { id: string; displayName: string }
  workspaces: WorkspaceSummaryDto[]
}

export type SessionDto = { token: string; expiresAt: string }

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

export type PricingPlanDto = {
  id: 'start' | 'business' | 'pro' | 'enterprise'
  monthlyMinor: number | null
  yearlyMinor: number | null
  recommended: boolean
  maxUsers: number | null
  maxAiActionsPerPeriod: number | null
  maxActiveAutomations: number | null
  maxAutomationExecutionsPerPeriod: number | null
  historyDays: number | null
  apiAccess: boolean
  includes: {
    aiPro: boolean
    analyticsPro: boolean
    callIntelligence: boolean
    whiteLabel: boolean
  }
}

export type PricingCatalogDto = {
  currency: 'RUB'
  trialDays: number
  cardRequiredForTrial: boolean
  annualMessageKeys: readonly string[]
  recommendedPlanId: 'business'
  defaultInterval: 'year'
  maxCrmConnections: number
  includedCrmConnections: number
  plans: PricingPlanDto[]
  crmPackages: Array<{ id: string; extraSlots: number; monthlyMinor: number }>
  addons: Array<{
    id: string
    monthlyMinor: number
    yearlyMinor: number
    availableOn: readonly string[]
  }>
  aiPackages: Array<{ id: string; actions: number; priceMinor: number }>
  setupServices: Array<{ id: string; priceMinor: number | null }>
  providerConfigured: boolean
}

export type BillingQuoteDto = {
  currency: 'RUB'
  dueNowMinor: number
  recurringMinor: number
  interval: 'month' | 'year' | null
  lines: Array<{ code: string; amountMinor: number }>
  warnings: string[]
}

export type BillingAccountDto = {
  exempt: boolean
  status: string
  planId: string | null
  interval: string | null
  trialDaysRemaining: number | null
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  scheduledPlanId: string | null
  crm: { included: number; extra: number; used: number; max: number; packageId: string }
  addons: Record<string, boolean>
  autoTopUp: { enabled: boolean; packageId: string; thresholdPercent: number }
  entitlements: {
    writesAllowed: boolean
    aiActionsAllowed: boolean
    maxUsers: number
    maxAiActions: number
    aiPro: boolean
    analyticsPro: boolean
    callIntelligence: boolean
    whiteLabel: boolean
  }
  usage: {
    aiActionsUsed: number
    aiActionsLimit: number
    warning: 70 | 90 | 100 | null
  }
  invoices: Array<{
    id: string
    amountMinor: number
    currency: 'RUB'
    status: string
    hostedUrl: string | null
    createdAt: string
  }>
  paused: { automations: boolean; ai: boolean; sync: boolean } | null
}

export type CheckoutDto = { id: string; url: string | null; quote: BillingQuoteDto }
