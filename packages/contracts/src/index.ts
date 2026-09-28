import type {
  AlertInstance,
  AlertKind,
  AlertRule,
  AlertSeverity,
  NotificationDestination,
  BusinessGraphRelation,
  CanonicalType,
  ConnectionCategory,
  ConnectionKind,
  ConnectionStatus,
  ConnectorCapabilities,
  CoverageLevel,
  DataQualitySection,
  DashboardLayout,
  DashboardWidgetLayout,
  DataQualitySeverity,
  MetricAvailability,
  MetricProvenance,
  IdentityMethod,
  Investigation,
  MetricUnavailableReason,
  MetricUnit,
  OutcomeState,
  Period,
  PrivacyDeleteResult,
  RetentionPolicy,
  RevenueType,
  SyncJobState,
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

export type DashboardWidgetLayoutDto = DashboardWidgetLayout
export type DashboardLayoutDto = DashboardLayout
export type DashboardLayoutResponseDto = { layout: DashboardLayoutDto | null }
export type UpdateDashboardLayoutDto = Omit<DashboardLayout, 'updatedAt'>

export type CreateWorkspaceDto = {
  name: string
  baseCurrency: string
  timezone: string
  expectedBusinessSources: number
}

export type UpdateWorkspaceDto = { name?: string; expectedBusinessSources?: number }

export type RetentionPolicyDto = RetentionPolicy
export type UpdateRetentionPolicyDto = Pick<
  RetentionPolicy,
  'rawEnvelopeDays' | 'canonicalRecordDays' | 'operationalSignalDays'
>
export type PrivacyDeleteResultDto = PrivacyDeleteResult
export type WorkspacePrivacyExportDto = {
  schemaVersion: 1
  generatedAt: string
  workspace: {
    id: string
    name: string
    baseCurrency: string
    timezone: string
    locale: string
  }
  connections: Array<{
    id: string
    kind: ConnectionKind
    displayName: string
    providerKey: string
    category: string
    status: ConnectionStatus
    createdAt: string
  }>
  records: Array<{
    id: string
    canonicalType: CanonicalType
    state: string | null
    occurredAt: string
    updatedAt: string
    identifiers: Array<{ method: IdentityMethod; value: string }>
    attributes: Record<string, unknown>
  }>
  audit: Array<{
    id: string
    actorId: string
    action: string
    targetType: string
    targetId: string
    at: string
    details: Record<string, string | number | boolean | null>
  }>
}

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

export type MetricDefinitionDto = {
  key: string
  displayName: string
  description: string
  category: 'traffic' | 'pipeline' | 'revenue' | 'customer' | 'attribution' | 'advertising'
  unit: MetricUnit
  currencyBehavior: 'none' | 'workspace_base'
  aggregation: 'count' | 'sum' | 'ratio' | 'average' | 'snapshot'
  formula: string
  sourceRequirements: string[]
  allowedDimensions: Array<'acquisition_channel'>
  timeGrains: Array<'period' | 'day'>
  nullBehavior: 'unavailable'
  freshness: 'source_driven'
  crossSource: boolean
  version: number
  owner: 'aera'
}

export type MetricCatalogDto = { metrics: MetricDefinitionDto[] }

export type AnalyticsQueryDto = {
  metricKey: string
  days?: 7 | 14 | 30 | 90
  from?: string
  to?: string
  dimensions?: Array<'acquisition_channel'>
  timeGrain?: 'period' | 'day'
}

export type AnalyticsQueryRowDto = {
  dimensions: Record<string, string>
  value: number | null
  comparisonValue: number | null
  change: number | null
  trust: TrustClass
  availability: MetricAvailability
}

export type AnalyticsSeriesPointDto = { at: string; value: number }

export type AnalyticsQueryResultDto = {
  definition: MetricDefinitionDto
  period: Period
  comparison: Period
  metric: MetricDto
  data: AnalyticsQueryRowDto[]
  series: AnalyticsSeriesPointDto[]
  warnings: string[]
}

export type AskAeraRequestDto = {
  question: string
  days?: 7 | 14 | 30 | 90
}

export type AiNarrativeDto = {
  text: string
  providerId: string
  model: string
  promptVersion: string
  usage: { inputTokens: number; outputTokens: number; costMicros: number }
}

export type AskAeraResponseDto = {
  status: 'answered' | 'unavailable' | 'unsupported'
  answerKey:
    | 'ask.answer.metric'
    | 'ask.answer.metricByChannel'
    | 'ask.answer.metricComparison'
    | 'ask.answer.metricTrend'
    | 'ask.answer.investigation'
    | 'ask.answer.investigationUnavailable'
    | 'ask.answer.dataQuality'
    | 'ask.answer.integrationHealth'
    | 'ask.answer.unavailable'
    | 'ask.answer.unsupported'
    | 'ask.answer.dimensionUnsupported'
    | 'ask.answer.timeGrainUnsupported'
  params: Record<string, string | number>
  plan: {
    intent:
      | 'metric_lookup'
      | 'metric_comparison'
      | 'metric_trend'
      | 'investigation_reason'
      | 'data_quality'
      | 'integration_health'
      | 'unsupported'
    metricKey: string | null
    dimensions: Array<'acquisition_channel'>
    periodPreset:
      | 'request_default'
      | 'today'
      | 'yesterday'
      | 'this_week'
      | 'last_week'
      | 'this_month'
      | 'last_month'
      | 'last_7_days'
      | 'last_14_days'
      | 'last_30_days'
      | 'last_90_days'
    timeGrain: 'period' | 'day'
    compare: boolean
  }
  evidence: AnalyticsQueryResultDto | null
  investigation: InvestigationDto | null
  dataQuality: DataQualityDto | null
  connections: ConnectionsDto | null
  narrative: AiNarrativeDto | null
  citations: Array<{
    metricKey: string
    trust: TrustClass
    availability: MetricAvailability
    calculatedAt: string
    dataFreshnessSeconds: number | null
    provenance: MetricProvenance[]
  }>
  warnings: string[]
}

/** What the desktop shows for a source's synchronization; never an endless spinner. */
export type SyncUiState =
  | 'queued'
  | 'syncing'
  | 'partial'
  | 'succeeded'
  | 'rate_limited'
  | 'action_required'
  | 'mapping_required'
  | 'failed'
  | 'stale'

export type SyncJobDto = {
  id: string
  kind: 'initial' | 'incremental' | 'reconciliation' | 'webhook'
  state: SyncJobState
  recordsFetched: number
  recordsNormalized: number
  duplicates: number
  warnings: string[]
  retryCount: number
  nextRetryAt: string | null
  startedAt: string
  finishedAt: string | null
  errorCode: string | null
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
  syncState: SyncUiState
  lastJob: SyncJobDto | null
  /** Configured resources of user-described sources (non-secret). */
  resources: Array<{ key: string; entityType: string }>
}

export type RestAuthDto =
  | { kind: 'none' }
  | { kind: 'bearer' }
  | { kind: 'api_key_header'; headerName: string }
  | { kind: 'basic' }

/** Sent to the API only; never returned and never stored on the desktop. */
export type RestSecretsDto = {
  token?: string
  apiKey?: string
  username?: string
  password?: string
}

export type RestPaginationDto =
  | { kind: 'none' }
  | { kind: 'page'; pageParam: string; sizeParam?: string; firstPage: 0 | 1 }
  | { kind: 'offset'; offsetParam: string; limitParam: string }
  | { kind: 'cursor'; cursorParam: string; nextCursorPath: string; sizeParam?: string }

export type RestResourceDto = {
  key: string
  entityType: string
  path: string
  query?: Record<string, string>
  responseRoot?: string
  pagination?: RestPaginationDto
  pageSize?: number
  timeoutMs?: number
  idPath: string
  createdAtPath?: string
  updatedAtPath?: string
  updatedSinceParam?: string
}

export type RestConnectionDto = {
  baseUrl: string
  auth: RestAuthDto
  staticHeaders?: Record<string, string>
}

export type FieldRuleDto = { path: string }
export type EntityFieldMapDto = {
  amount?: { path: string; unit: 'major' | 'minor' }
  currency?: { path: string } | { fixed: string }
  status?: FieldRuleDto
  label?: FieldRuleDto
  relations?: Partial<Record<'customer' | 'lead' | 'outcome', { path: string; target: string }>>
  confirmed?: { always: true } | { path: string; values: string[] }
  refund?: { path: string; values: string[] }
  operational?: {
    kind: { fixed: 'metric' | 'deployment' | 'incident' } | { path: string }
    signalKey: { fixed: string } | { path: string }
    unit: { fixed: 'ratio' | 'milliseconds' | 'count' | 'bytes' | 'event' } | { path: string }
    value?: { path: string }
    baselineValue?: { path: string }
    changeRatio?: { path: string }
    service?: { path: string }
    environment?: { path: string }
    deploymentVersion?: { path: string }
    severity?: { path: string }
    endedAt?: { path: string }
  }
  crossReferences?: Array<{ field: string; path: string }>
}
export type StatusMapsDto = Partial<Record<string, Record<string, OutcomeState>>>

export type LinkRuleDto = { field: string; toConnectionId: string; toProviderEntityType: string }

export type RestTestRequestDto = {
  connection: RestConnectionDto
  secrets: RestSecretsDto
  path?: string
}
export type RestTestResultDto = {
  reachable: boolean
  authAccepted: boolean | null
  httpStatus: number | null
  latencyMs: number | null
  code: string
}

export type RestSampleRequestDto = {
  connection: RestConnectionDto
  resource: RestResourceDto
  secrets: RestSecretsDto
}
export type DiscoveredFieldDto = {
  path: string
  type: 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array'
  example: string | null
  presence: number
}
export type RestSampleResultDto = {
  records: unknown[]
  recordCount: number
  hasMore: boolean
  fields: DiscoveredFieldDto[]
  rootCandidates: string[]
}

export type RestDraftDto = {
  connection: RestConnectionDto
  resources: RestResourceDto[]
  secrets: RestSecretsDto
  fieldMaps: Record<string, EntityFieldMapDto>
  statusMaps: StatusMapsDto
  links?: LinkRuleDto[]
}

export type MappingIssueDto = {
  resource: string
  field: string
  code: string
  severity: 'error' | 'warning'
}

export type MappingPreviewRowDto = {
  resource: string
  canonicalType: string
  externalId: string | null
  amountMinor: number | null
  currency: string | null
  nativeStatus: string | null
  state: OutcomeState | null
  occurredAt: string | null
  confirmed: boolean | null
  problems: string[]
}

export type RestValidationDto = {
  valid: boolean
  issues: MappingIssueDto[]
  preview: MappingPreviewRowDto[]
  statuses: Record<string, string[]>
  capabilities: ConnectorCapabilities
}

export type ActivateRestSourceDto = RestDraftDto & { displayName: string }
export type ActivatedSourceDto = {
  connection: ConnectionDto
  jobId: string
  jobState: SyncJobState
}

export type RotateRestCredentialsDto = { secrets: RestSecretsDto }
export type UpdateRestSourceDto = {
  displayName: string
  connection: RestConnectionDto
  resources: RestResourceDto[]
  /** Required when the authentication scheme changes; otherwise omitted to preserve credentials. */
  secrets?: RestSecretsDto
}
export type ConnectionMutationDto = { connection: ConnectionDto; jobId: string | null }

export type MappingChangeDto = {
  scope: 'field' | 'status'
  resourceOrType: string
  field: string
  before: string | null
  after: string | null
}

export type MappingImpactDto = {
  currentVersion: number
  changes: MappingChangeDto[]
  affectedRecords: number
  /** True when already-synced records would be reinterpreted; saving then needs confirmation. */
  changesHistoricalSemantics: boolean
  validation: RestValidationDto
}

export type UpdateMappingDto = {
  baseVersion: number
  fieldMaps: Record<string, EntityFieldMapDto>
  statusMaps: StatusMapsDto
  confirmHistoricalChange?: boolean
}

export type MappingUpdatedDto = { version: number; reprocessJobId: string | null }

export type ConnectionDetailDto = {
  connection: ConnectionDto
  source: {
    baseUrl: string
    authKind: RestAuthDto['kind']
    headerName: string | null
    staticHeaderNames: string[]
    resources: RestResourceDto[]
  } | null
  mapping: {
    version: number
    createdAt: string
    createdBy: string
    fieldMaps: Record<string, EntityFieldMapDto>
    statusMaps: StatusMapsDto
  } | null
  mappingHistory: Array<{ version: number; createdAt: string; createdBy: string }>
  jobs: SyncJobDto[]
  linkRules: LinkRuleDto[]
  issues: DataQualityIssueDto[]
}

export type ConnectionsDto = {
  businessSlots: { used: number; max: number }
  connections: ConnectionDto[]
}

export type IntegrationCatalogEntryDto = {
  providerKey: string
  displayName: string
  categories: ConnectionCategory[]
  wave: 'builtin' | 'phase1-business' | 'phase1-observability'
  implementationStatus: 'production' | 'beta' | 'development' | 'planned'
  connectable: boolean
  liveVerification: 'verified' | 'required' | 'not_applicable'
  apiVersion: string | null
  authMethods: string[]
  supportedObjects: string[]
  supportedMetrics: string[]
  supportedDimensions: string[]
  sync: {
    initial: boolean
    incremental: boolean
    scheduled: boolean
    manual: boolean
    historicalBackfill: boolean
    webhookTriggered: boolean
  }
  writeActionsEnabled: boolean
  availabilityNotes: string[]
  setupNotes: string[]
}

export type IntegrationCatalogDto = { providers: IntegrationCatalogEntryDto[] }

export type BusinessGraphNodeDto = {
  id: string
  canonicalType: CanonicalType
  connectionId: string
}

export type BusinessGraphEdgeDto = {
  from: BusinessGraphNodeDto
  to: BusinessGraphNodeDto
  relationType: BusinessGraphRelation
  sourceConnectionId: string | null
  attributionMethod: IdentityMethod
  confidence: 1
  validFrom: string
  validTo: string | null
}

export type BusinessGraphDto = {
  edges: BusinessGraphEdgeDto[]
  generatedAt: string | null
  totalEdges: number
  hasMore: boolean
}

export type InvestigationDto = Investigation
export type InvestigationsDto = { investigations: InvestigationDto[] }
export type CreateInvestigationDto = { insightId: string; period: Period }

export type AlertRuleDto = AlertRule
export type AlertRulesDto = { rules: AlertRuleDto[] }
export type AlertDto = AlertInstance
export type AlertsDto = { alerts: AlertDto[]; rules: AlertRuleDto[] }
export type CreateAlertRuleDto = {
  name: string
  kinds: AlertKind[]
  minimumSeverity: AlertSeverity
  destinations: NotificationDestination[]
}
export type UpdateAlertRuleDto = Partial<CreateAlertRuleDto> & { enabled?: boolean }

export type OAuthStartDto = {
  authorizationUrl: string
  expiresAt: string
}

export type OAuthCallbackDto = {
  connection: ConnectionDto
  jobId: string
  jobState: SyncJobState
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
  /**
   * Business summary from normalized data only. Expected and verified revenue are always
   * separate entries; a metric the sources cannot support is present with value null.
   */
  summary: MetricDto[]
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

export type HealthDto = {
  status: 'ok'
  version: string
  commitSha: string | null
  uptimeSeconds: number
}
