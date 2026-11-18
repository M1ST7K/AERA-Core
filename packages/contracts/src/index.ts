import type {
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
  MetricUnavailableReason,
  MetricUnit,
  OutcomeState,
  Period,
  RevenueType,
  SyncJobState,
  TrustClass,
  WorkspaceMembershipStatus,
  WorkspacePermission,
  WorkspaceRole,
  WorkspaceIndustry,
  WorkspaceReportingPeriod,
  AnalyticsAnnotation,
  AnalyticsView,
  SavedChart,
  SavedChartSpec,
  ExplainedRecord,
  ReportDelivery,
  ReportDeliveryChannel,
  ReportSliceType,
  ReportSubscription,
  ReportSubscriptionInput,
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
    /** Permission the server evaluated and denied. Display only. */
    requiredPermission?: string
  }
}

export type WorkspaceSummaryDto = {
  id: string
  name: string
  role: WorkspaceRole
  status: 'active' | 'suspended' | 'deleted'
  permissions: WorkspacePermission[]
  isDemo: boolean
  baseCurrency: string
  timezone: string
  locale: string
  /** Onboarding plan (1..maxBusinessSources); null until chosen. */
  expectedBusinessSources: number | null
  maxBusinessSources: number
  /** Company settings; null until the owner chooses. */
  industry: WorkspaceIndustry | null
  reportingPeriod: WorkspaceReportingPeriod | null
  /** Cross-source reconciliation alert threshold, %. null = the default (20). */
  reconciliationThresholdPercent: number | null
}

export type UserDto = { id: string; email: string | null; displayName: string }

export type MeDto = {
  user: UserDto
  workspaces: WorkspaceSummaryDto[]
}

export type BootstrapState = 'WORKSPACE_REQUIRED' | 'WORKSPACE_READY'

export type BootstrapMembershipDto = {
  id: string
  workspaceId: string
  userId: string
  role: WorkspaceRole
  status: WorkspaceMembershipStatus
  invitedAt: string | null
  joinedAt: string | null
  permissions: WorkspacePermission[]
}

export type BootstrapDto = {
  user: UserDto
  state: BootstrapState
  organizations: WorkspaceSummaryDto[]
  organization: WorkspaceSummaryDto | null
  membership: BootstrapMembershipDto | null
  entitlements: {
    maxBusinessConnections: number
    maxUsers: number
    maxLocations: number
    historyDays: number
    aiEnabled: boolean
    advancedInsights: boolean
    exportEnabled: boolean
  } | null
  subscription: null
  onboarding: null
  notifications: null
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

export type UpdateWorkspaceDto = {
  name?: string
  expectedBusinessSources?: number
  industry?: WorkspaceIndustry | null
  reportingPeriod?: WorkspaceReportingPeriod | null
  /** Integer 1–100; null restores the default (20). */
  reconciliationThresholdPercent?: number | null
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

/**
 * A KPI card. `delta` is current − comparison in the metric's unit (percentage points as a ratio
 * difference for ratios); it and `direction` are null whenever either side is unknown, so a
 * missing comparison is never shown as 0%.
 */
export type KpiDto = MetricDto & {
  delta: number | null
  direction: 'up' | 'down' | 'flat' | null
  comparisonAvailability: MetricAvailability
}

export type KpiDropReason = 'NOT_PINNABLE' | 'DUPLICATE' | 'UNAVAILABLE' | 'OVER_LIMIT'

export type KpiOptionDto = {
  key: string
  unit: MetricUnit
  /** false when the connected sources cannot produce the metric at all. */
  available: boolean
  unavailableReason?: MetricUnavailableReason
  pinned: boolean
}

/**
 * The resolved KPI preference of the calling user. The same resolution feeds the dashboard and
 * the Telegram digest and mini-app of the user's linked account.
 */
export type KpiPreferenceDto = PeriodsDto & {
  mode: 'auto' | 'pinned'
  /** Keys stored in the user's overview layout (`kpi_strip.config.metricKeys`); empty in auto. */
  pinned: string[]
  /** Keys rendered, in order. */
  keys: string[]
  /** Keys added from the automatic selection to reach the minimum. */
  filled: string[]
  dropped: Array<{ key: string; reason: KpiDropReason }>
  options: KpiOptionDto[]
  limits: { min: number; max: number }
  kpis: KpiDto[]
}

export type UpdateKpiPreferenceDto = { metricKeys: string[] }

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
  /**
   * How access can be renewed on this same source: the catalog key form (`key`, PUT credentials
   * with `values`) or new consent (`oauth`, OAuth start with `connectionId`). Null: add it anew.
   */
  reconnect?: { method: 'key' | 'oauth'; provider: string } | null
}

export type RestAuthDto =
  { kind: 'bearer' } | { kind: 'api_key_header'; headerName: string } | { kind: 'basic' }

/** Every strategy a stored source may use; catalog presets add the kinds after `basic`. */
export type RestAuthKindDto =
  | RestAuthDto['kind']
  | 'header_template'
  | 'query_param'
  | 'path_secret'
  | 'body_template'
  | 'token_exchange'
  | 'oauth2'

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
  amount?: { path: string; unit: 'major' | 'minor' | 'micro' }
  currency?: { path: string } | { fixed: string }
  status?: FieldRuleDto
  label?: FieldRuleDto
  relations?: Partial<Record<'customer' | 'lead' | 'outcome', { path: string; target: string }>>
  confirmed?: { always: true } | { path: string; values: string[] }
  refund?: { path: string; values: string[] }
  crossReferences?: Array<{ field: string; path: string }>
  /** Ad spend resources only (ADR-018). */
  campaignId?: { path: string } | { fixed: string }
  campaignName?: FieldRuleDto
  impressions?: FieldRuleDto
  clicks?: FieldRuleDto
  utm?: Partial<Record<'source' | 'medium' | 'campaign', { path: string } | { fixed: string }>>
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

/** amoCRM onboarding probe: account and pipelines with the suggested meaning of every stage. */
export type AmoTestResultDto =
  | {
      ok: true
      account: { descriptor: string; name: string | null; currency: string }
      pipelines: Array<{
        id: string
        name: string
        statuses: Array<{ key: string; name: string; state: string }>
      }>
    }
  | { ok: false; code: string }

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
    authKind: RestAuthKindDto
    headerName: string | null
    /** Catalog preset the source was built from; such sources are managed by the preset. */
    template: string | null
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

/**
 * Read-only rows synced from connected sources, shown next to native records. No contact
 * details are stored for these rows, so the DTO carries only the stored label, stage, outcome,
 * expected value and source. Expected value is never paid revenue.
 */
export type SyncedRecordObject = 'deal' | 'contact'

export type SyncedRecordDto = {
  id: string
  object: SyncedRecordObject
  sourceRecordId: string
  label: string | null
  pipeline: string | null
  stage: string | null
  /** The source's own pipeline and stage ids, for moving the deal there; null when unknown. */
  pipelineId: string | null
  stageId: string | null
  state: string | null
  expectedValue: { amountMinor: number; currency: string } | null
  /**
   * Deals only: the client or company the source links the deal to. `label` is the name exactly as
   * the source gave it, or null when the source has none (never a made-up name).
   */
  counterparty: { id: string; sourceRecordId: string; label: string | null } | null
  connection: { id: string; name: string }
  occurredAt: string
  updatedAt: string
}

export type SyncedRecordsDto = {
  object: SyncedRecordObject
  total: number
  items: SyncedRecordDto[]
  page: { limit: number; nextCursor: string | null }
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
  /** Exact half-open period applied by Core for this revenue response. */
  period?: Period
  /** Null means a reported payment/refund has no usable amount; never coerce it to zero. */
  daily: Array<{ date: string; verifiedPaid: number | null; refunded: number | null }>
  /** Additive local calendar rows for capable clients; legacy daily stays UTC. */
  dailyLocal?: Array<{ date: string; verifiedPaid: number | null; refunded: number | null }>
  /** IANA time zone of dailyLocal; do not interpret those rows as UTC dates. */
  dailyTimeZone?: string
  byConnection: Array<{ connectionId: string; verifiedPaid: number | null }>
  byProduct: Array<{ label: string; verifiedPaid: number | null }>
  conflicts: Array<{ concept: string; count: number }>
  limitations?: DimensionLimitationDto[]
}

/** One payment source on the home revenue card. Paid money only; unknown is null, never 0. */
export type RevenueSourceDto = {
  connectionId: string
  displayName: string
  category: string
  paidMinor: number | null
  previousPaidMinor: number | null
  /** Verified incoming payment average, not a completed-deal average; unknown remains null. */
  averagePaymentMinor: number | null
  previousAveragePaymentMinor: number | null
  health: 'ok' | 'attention'
  lastSyncAt: string | null
}

export type RevenueSourcesDto = {
  currency: string
  period: Period
  comparison: Period
  /** `all` or a connection id. */
  mainSource: string
  /** True while the owner has not chosen (or the chosen source is gone). */
  mainSourceIsDefault: boolean
  sources: RevenueSourceDto[]
  /** The same payment seen in two sources counts once. */
  total: { paidMinor: number | null; previousPaidMinor: number | null; averagePaymentMinor: number | null; previousAveragePaymentMinor: number | null; duplicatesRemoved: number }
  /** For the main source, or the deduplicated total when `all`. */
  daily: Array<{ date: string; paidMinor: number | null }>
}

export type UpdateMainRevenueSourceDto = { mainSource: string }

export type PeriodsDto = { period: Period; comparison: Period }

export type DashboardDto = PeriodsDto & {
  workspace: WorkspaceSummaryDto
  /**
   * Up to four KPIs: the calling user's resolved pinned preference, or — without one — the
   * automatic selection from what the connected sources can actually support.
   */
  kpis: KpiDto[]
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
  limitations?: DimensionLimitationDto[]
}

export type FunnelDto = PeriodsDto & {
  stages: FunnelStageDto[]
  metrics: MetricDto[]
  limitations?: DimensionLimitationDto[]
}
export type SourcesDto = PeriodsDto & {
  rows: SourceRowDto[]
  coverage: MetricDto
  limitations?: DimensionLimitationDto[]
}
export type InsightsDto = PeriodsDto & { insights: InsightDto[] }

/**
 * CAC per ad account, channel and campaign. CAC = spend of the slice ÷ customers whose first
 * verified payment in the period is attributed to the slice; `cac: null` with a reason otherwise.
 */
export type CacRowDto = {
  dimension: 'account' | 'channel' | 'campaign'
  /** Stable identity: account `connectionId::externalAccountId`, channel key, campaign `connectionId::campaignId`. */
  key: string
  connectionId: string | null
  externalAccountId: string | null
  channelKey: string | null
  campaignId: string | null
  /** Display only; never an identity. */
  label: string | null
  /** Base-currency minor units; null = unknown. */
  spend: number | null
  acquired: number | null
  cac: number | null
  availability: 'available' | 'degraded' | 'unavailable'
  unavailableReason:
    | 'SPEND_SOURCE_NOT_CONNECTED'
    | 'PAYMENTS_NOT_CONNECTED'
    | 'SPEND_NOT_MAPPED'
    | 'ACQUISITION_NOT_LINKED'
    | 'NO_ACQUISITIONS'
    | null
}
export type CacBreakdownDto = {
  formulaVersion: number
  period: Period
  currency: string
  /** Workspace-wide `cac` metric for the same period. */
  metric: MetricDto
  spendCurrencyMismatch: boolean
  rows: CacRowDto[]
  limitations?: DimensionLimitationDto[]
}

export type ReconciliationSourceGroup = 'advertising' | 'crm' | 'accounting'
export type ReconciliationMeasureKey =
  'leads' | 'deals' | 'completed' | 'expected_revenue' | 'verified_revenue'
export type ReconciliationRowDto = {
  measure: ReconciliationMeasureKey
  group: ReconciliationSourceGroup
  unit: 'count' | 'money'
  value: number | null
  availability: 'available' | 'degraded' | 'unavailable'
  reason: 'SOURCE_NOT_CONNECTED' | 'MEASURE_NOT_REPORTED' | 'AWAITING_FIRST_SYNC' | null
  authority: boolean
  sources: Array<{
    connectionId: string
    displayName: string
    latestSyncAt: string | null
    freshnessSeconds: number | null
    degraded: boolean
  }>
  latestSyncAt: string | null
  freshnessSeconds: number | null
  matureAt: string
}
export type ReconciliationComparisonDto = {
  measure: ReconciliationMeasureKey
  unit: 'count' | 'money'
  from: ReconciliationSourceGroup
  to: ReconciliationSourceGroup
  fromValue: number | null
  toValue: number | null
  difference: number | null
  /** null with a small, zero or unknown denominator: never render as 0 %. */
  percent: number | null
  thresholdPercent: number
  status: 'unavailable' | 'immature' | 'stale' | 'small_denominator' | 'ok' | 'mismatch'
  matureAt: string
}
/** Advertising → CRM → accounting for one business period in the workspace zone. */
export type SourceReconciliationDto = {
  version: number
  period: Period
  reportingPeriod: WorkspaceReportingPeriod
  timezone: string
  currency: string
  thresholdPercent: number
  mature: boolean
  rows: ReconciliationRowDto[]
  comparisons: ReconciliationComparisonDto[]
}

export type TrackingBatchDto = { siteKey: string; events: unknown[] }
export type TrackingAcceptedDto = { accepted: number; rejected: number }

export type HealthDto = {
  status: 'ok'
  version: string
  commitSha: string | null
  uptimeSeconds: number
}

/** Integration catalog (GET /v1/connector-presets). Labels are already localized. */
export type ConnectorPresetMethodDto = 'native' | 'api' | 'integrator'

export type ConnectorPresetFieldDto = {
  key: string
  label: string
  help: string
  /** Secret inputs go to the server vault and are never returned. */
  secret: boolean
  placeholder: string | null
  optional: boolean
  default: string | null
  pattern: string | null
  options: Array<{ value: string; label: string }> | null
}

export type ConnectorPresetDto = {
  id: string
  name: string
  category: string
  region: 'ru' | 'global'
  method: ConnectorPresetMethodDto
  docsUrl: string
  reads: string
  notes: string | null
  /** Page where the key is issued (may contain `{{field}}` placeholders); omitted when unknown. */
  keyUrl?: string
  /** Short path to the key on that page; omitted when unknown. */
  keySteps?: string
  /** Present when the system can be connected by OAuth consent (`GET /v1/oauth/providers`). */
  oauth?: true
  /** Present when OAuth is the only way: the preset has no key to paste. */
  oauthOnly?: true
  /** Account sign-in with automatic server-side probe, activation and initial sync. */
  accountLogin?: { notice: string; fields: ConnectorPresetFieldDto[] }
  fields: ConnectorPresetFieldDto[]
  integrators: Array<{ id: string; name: string; url: string }>
  instructions: {
    reason: string
    steps: string[]
    events: Array<{ entityType: string; trigger: string; bodyTemplate: Record<string, unknown> }>
  } | null
}

export type ConnectorPresetsDto = { locale: 'ru' | 'en'; presets: ConnectorPresetDto[] }

/** OAuth consent connect (ADR-017). Tokens never appear in any of these. */
/** Equal to the catalog preset id of the system (`^[a-z0-9][a-z0-9-]{0,47}$`). */
/** Provider-neutral registered connector id, validated against the published catalog. */
export type OAuthProviderIdDto = string
export type OAuthProvidersDto = {
  providers: Array<{
    id: OAuthProviderIdDto
    configured: boolean
    needsPortal: boolean
    /**
     * Keys of the preset's non-secret inputs (e.g. the account or property id) the site collects
     * and sends as `values` to /start; labels and help come from the preset catalog.
     */
    fields: string[]
  }>
}
/** Smart Connect catalog entry: safe, public metadata and the planned way to connect. */
export type IntegrationProviderDto = {
  id: string
  name: string
  category: string
  region: 'ru' | 'global'
  manifestVersion: string
  /** Official methods, simplest first: oauth, provider_install, api_key, webhook, integrator. */
  supportedAuth: string[]
  /** Registration phase of AERA's provider app (Smart Connect ТЗ 08.1). */
  registration: string
  /** The planned main action: connect, install, api_key, webhook, integrator or request. */
  action: string
  method: string
  alternatives: Array<{ action: string; method: string }>
  /** Why one-click consent is not offered: APP_NOT_CONFIGURED, APP_NOT_APPROVED, … */
  delegatedUnavailable?: string
  /** Restricted owner-only pre-publication Bitrix24 test, never a public app approval. */
  testOnly?: boolean
  /** Canonical portal of the test app. */
  testPortal?: string
  /** The granted access also allows writing to the system; shown before consent. */
  writeAccess: boolean
  dataClass: 'business' | 'personal' | 'financial' | 'health'
  docsUrl: string
  keyUrl?: string
}
export type IntegrationProvidersDto = { providers: IntegrationProviderDto[] }

/** Smart Connect plan: the main action, alternatives and what the consent will cover. */
export type SmartConnectPlanDto = {
  providerId: string
  name: string
  action: string
  method: string
  alternatives: Array<{ action: string; method: string }>
  delegatedUnavailable?: string
  manifestVersion: string
  consent: {
    reads: { ru: string; en: string }
    writeAccess: boolean
    dataClass: 'business' | 'personal' | 'financial' | 'health'
    docsUrl: string
    notes?: { ru: string; en: string }
  }
}
/** Server-side connect attempt (ТЗ §10.1); survives a closed tab. */
export type ConnectAttemptDto = {
  id: string
  providerId: string
  method: string
  /** WAITING_PROVIDER_AUTH, WAITING_API_KEY, …, COMPLETED_AUTHORIZED, CANCELLED, FAILED, EXPIRED */
  state: string
  failureCode: string | null
  connectionId: string | null
  targetConnectionId: string | null
  createdAt: string
  expiresAt: string
}
export type SmartConnectAttemptCreatedDto = {
  attempt: ConnectAttemptDto
  plan: SmartConnectPlanDto
  created: boolean
}
/** Lifecycle of one source: AUTHORIZED is not loaded data; CONNECTED needs a successful sync. */
export type ConnectionHealthDto = {
  connectionId: string
  lifecycle: string
  status: string
  paused: boolean
  pausedAt: string | null
  lastSuccessAt: string | null
  lastAttemptAt: string | null
  lastJob: {
    state: string
    errorCode: string | null
    startedAt: string
    finishedAt: string | null
  } | null
  tokenExpiresAt: string | null
  safeErrorCode: string | null
}
export type OAuthStartRequestDto = { portal?: string; values?: Record<string, string> }
export type OAuthStartDto = { authorizeUrl: string; nonce: string }
export type OAuthCompleteRequestDto = {
  code: string
  state: string
  nonce: string
  referer?: string
  domain?: string
  serverDomain?: string
}
/** `source` is the new connection with its initial sync job. */
export type OAuthCompletedDto = {
  workspaceId: string
  source: ConnectionDto & Pick<ActivatedSourceDto, 'jobId' | 'jobState'>
}

/** Sent to the API only; secret values are never stored on the desktop. */
export type CreatePresetSourceDto = { displayName?: string; values: Record<string, string> }

export type ActivatedPresetSourceDto = Omit<ActivatedSourceDto, 'jobId' | 'jobState'> & {
  /** null for webhook sources: data arrives when the platform sends it, no sync job runs. */
  jobId: string | null
  jobState: SyncJobState | null
  /** Integrator presets only: where the platform posts events. The secret is shown once. */
  webhook: { path: string; header: string; secret: string } | null
}

export type DimensionLimitationDto = {
  code: 'TEAM_DIMENSION_ABSENT' | 'UNKNOWN_CONNECTION' | 'FILTER_APPLIED'
  dimension: 'team' | 'connection' | 'channel' | 'funnel' | 'owner'
}

export type AnalyticsViewDto = AnalyticsView
export type AnalyticsAnnotationDto = AnalyticsAnnotation
export type AnalyticsViewsDto = { views: AnalyticsViewDto[] }
export type AnalyticsViewResponseDto = { view: AnalyticsViewDto | null }
export type AnalyticsAnnotationsDto = { annotations: AnalyticsAnnotationDto[] }

export type AnalyticsDimensionsDto = {
  connections: Array<{ id: string; displayName: string }>
  channels: string[]
  owners: Array<{ id: string; label: string }>
  funnel: Array<{ key: 'sessions' | 'intents' | 'committed' | 'completed' | 'paid' }>
  team: { available: false; reason: 'TEAM_DIMENSION_ABSENT' }
}

export type AnalyticsRecordsGroupBy = 'day' | 'week' | 'month' | 'channel' | 'connection'
export type AnalyticsRecordsSort = '-occurredAt' | 'occurredAt' | '-amount' | 'amount'

export type AnalyticsRecordsBucketDto = {
  key: string
  value: number
  /** Same bucket in the comparison period; null for time buckets (they do not align by key). */
  comparisonValue: number | null
  rows: number
}

/** A saved chart («Сохранить в дашборд»). The spec is immutable; numbers come from `/data`. */
export type SavedChartDto = SavedChart
export type SavedChartsDto = { charts: SavedChartDto[] }
/** POST result: `created: false` means this owner already saved the same spec. */
export type SavedChartSaveDto = { chart: SavedChartDto; created: boolean }

/**
 * GET /workspaces/:id/analytics/charts/:chartId/data — the chart recomputed now from canonical
 * facts. Values are the metric's unit (money in base-currency minor units); unknown is never 0.
 */
export type SavedChartDataDto = {
  chartId: string
  spec: SavedChartSpec
  metric: MetricDto
  period: { from: string; to: string }
  comparisonPeriod: { from: string; to: string }
  computedAt: string
  buckets: AnalyticsRecordsBucketDto[]
  unknownAmountRows: number
  limitations: DimensionLimitationDto[]
}

/**
 * GET /workspaces/:id/analytics/metrics/:metricKey/records — the records behind one metric.
 * For an additive metric `total.value` equals `metric.value`: the included rows add up to the
 * number on screen. Rows are paged with an opaque `cursor`; `records` is one page.
 */
export type AnalyticsRecordsDto = {
  metric: MetricDto
  calculationVersion: number
  records: ExplainedRecord[]
  /** True when more pages exist (kept for older clients; prefer `nextCursor`). */
  truncated: boolean
  reason: 'METRIC_NOT_RECORD_BACKED' | 'ROW_CAP' | null
  limitations: DimensionLimitationDto[]
  aggregation: 'sum' | 'count' | null
  /** Additive metrics a ratio or estimate is calculated from. */
  components: string[]
  total: {
    value: number
    comparisonValue: number | null
    rows: number
    unknownAmountRows: number
    excludedRows: number
  } | null
  groupBy: AnalyticsRecordsGroupBy
  sort: AnalyticsRecordsSort
  breakdown: AnalyticsRecordsBucketDto[]
  nextCursor: string | null
}

/**
 * A regular report on a saved slice. The recipient is a workspace member; the channel resolves
 * to that member's own linked destination (never a raw chat id). `status: 'invalid'` with
 * `invalidReason` means the slice is gone or no longer visible: nothing is sent until edited.
 */
export type ReportSubscriptionDto = Omit<ReportSubscription, 'workspaceId'> & {
  /** Current name of the slice; null when it cannot be resolved. */
  sliceName: string | null
  /** The recipient has a linked destination for the channel right now. */
  recipientReady: boolean
}

export type ReportSubscriptionsDto = {
  items: ReportSubscriptionDto[]
  limits: { perWorkspace: number; perOwner: number; deliveriesPerWorkspacePerDay: number }
  channels: Array<{ channel: ReportDeliveryChannel; available: boolean }>
}

export type ReportDeliveryDto = Pick<
  ReportDelivery,
  'id' | 'slot' | 'status' | 'attempts' | 'errorCode' | 'nextAttemptAt' | 'sentAt'
>

export type ReportSubscriptionDetailDto = ReportSubscriptionDto & {
  /** Latest 20 deliveries, newest slot first. */
  deliveries: ReportDeliveryDto[]
}

/** `weekday` (1–7, ISO) only for weekly, `dayOfMonth` (1–31) only for monthly. */
export type CreateReportSubscriptionDto = Omit<ReportSubscriptionInput, 'enabled'> & {
  enabled?: boolean
}
export type UpdateReportSubscriptionDto = Partial<ReportSubscriptionInput>

export type ReportSliceOptionDto = {
  sliceType: ReportSliceType
  sliceId: string
  name: string
  /** false for slices a report cannot be built from (custom-object datasets). */
  supported: boolean
}
export type ReportSlicesDto = { items: ReportSliceOptionDto[] }

export type ServiceTopicDto = { id: string; label: string }
export type ServiceTopicCatalogDto = {
  source: 'default' | 'workspace'
  items: ServiceTopicDto[]
}
export type UpdateServiceTopicCatalogDto = { topics: ServiceTopicDto[] | null }
export type TicketTagsOriginDto = 'ai' | 'user'

export type AiUsageKindDto = {
  kind: 'ask' | 'call_transcription' | 'call_analysis' | 'ticket_classify'
  count: number
  subjects: number
  promptTokens: number | null
  completionTokens: number | null
  audioMs: number | null
  unmeasured: number
  costMinor: number | null
}

export type AiUsageSpendDto = {
  currency: 'RUB'
  pricesConfigured: boolean
  totalCostMinor: number | null
  kinds: AiUsageKindDto[]
  callAnalysis: { calls: number; averageCostMinor: number | null }
}

export type McpPiiLevelDto = 'hidden' | 'mask' | 'open'
export type McpPiiFieldsDto = {
  email: McpPiiLevelDto
  phone: McpPiiLevelDto
  name: McpPiiLevelDto
  notes: McpPiiLevelDto
  contactId: McpPiiLevelDto
}
export type McpPiiSettingsDto = {
  workspaceId: string
  source: 'default' | 'workspace'
  fields: McpPiiFieldsDto
}
export type UpdateMcpPiiSettingsDto = { fields: Partial<McpPiiFieldsDto> }

export type AiUsageDto = {
  workspaceId: string
  from: string
  to: string
  requests: {
    used: number
    limit: number
    remaining: number
    periodStart: string
    periodEnd: string
  } | null
  warning: 'near' | 'reached' | null
  spend: AiUsageSpendDto
  cost: { currency: 'RUB'; pricesConfigured: boolean; day: AiUsageSpendDto; month: AiUsageSpendDto }
}

/** Core #348: a reviewed CRM action, previewed but not executed. */
export type CrmActionIntentDto =
  | { kind: 'create_task'; dealId: string; text: string; dueAt: string; responsibleUserId: string }
  | { kind: 'change_assignee'; dealId: string; responsibleUserId: string }
  | { kind: 'change_stage'; dealId: string; pipelineId: string; stageId: string }
export type CrmActionPreviewDto = {
  proposalId: string
  /** Sent back unchanged with the confirmation, together with the same action. */
  exactPayloadHash: string
  provider: string
  connectionId: string
  action: CrmActionIntentDto
  changes: Array<{
    field: string
    before: string | number | boolean | null
    after: string | number | boolean | null
  }>
  /** Message key of the consequence text. */
  consequence: string
  presentedAt: string
  expiresAt: string
  executed: false
}
export type CrmActionResultDto = {
  proposalId: string
  /** blocked: nothing was sent. unknown: sent, the CRM did not confirm; check it before retrying. */
  status: 'blocked' | 'succeeded' | 'failed' | 'unknown'
  /** The CRM was re-read after the write: true when the change is there, null when unknown. */
  verified: boolean | null
  errorCode: string | null
  needsReconciliation: boolean
}
/** available false: the connected access cannot list users; the id must be entered by hand. */
export type CrmUsersDto = { available: boolean; items: Array<{ id: string; name: string | null }> }
export type CrmActionJournalDto = {
  items: Array<{
    id: string
    proposalId: string
    event: 'previewed' | 'rejected' | 'executed'
    actorId: string
    at: string
    details: Record<string, string | number | boolean | null>
  }>
}
