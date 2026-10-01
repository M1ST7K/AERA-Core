import type {
  AccessMode,
  BillingPeriod,
  CheckoutAttemptStatus,
  ConnectionCategory,
  ConnectionKind,
  ConnectionStatus,
  ConnectorCapabilities,
  CoverageLevel,
  DataQualitySection,
  DashboardLayout,
  DashboardWidgetLayout,
  DataQualitySeverity,
  EffectiveEntitlements,
  EntitlementKey,
  MetricAvailability,
  MetricProvenance,
  MetricUnavailableReason,
  MetricUnit,
  OnboardingStep,
  PaymentStatus,
  OutcomeState,
  Period,
  PlanCode,
  RevenueType,
  SubscriptionChangeMode,
  SubscriptionChangeStatus,
  SubscriptionStatus,
  SyncJobState,
  TrialStatus,
  TrustClass,
  WorkspaceMembershipStatus,
  WorkspacePermission,
  WorkspaceRole,
  WorkspaceStatus,
} from '@aera/domain'
import type { NotificationSeverity, NotificationType } from '@aera/notifications'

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
  status: WorkspaceStatus
  role: WorkspaceRole
  permissions: WorkspacePermission[]
  isDemo: boolean
  baseCurrency: string
  timezone: string
  locale: string
  /** Onboarding plan (1..maxBusinessSources); null until chosen. */
  expectedBusinessSources: number | null
  maxBusinessSources: number
}

export type UserDto = {
  id: string
  email: string | null
  displayName: string
  firstName: string
  lastName: string | null
  locale: string
  timezone: string
  emailVerifiedAt: string | null
  status: 'ACTIVE' | 'BLOCKED' | 'DELETED'
  platformRole: 'USER' | 'ADMIN' | 'SUPPORT'
}

export type UpdateProfileDto = {
  firstName?: string
  lastName?: string | null
  locale?: string
  timezone?: string
}

export type EmailChangeRequestDto = { email: string }
export type EmailChangeConfirmDto = { token: string }
export type PasswordChangeDto = {
  currentPassword: string
  newPassword: string
}

export type MeDto = {
  user: UserDto
  workspaces: WorkspaceSummaryDto[]
}

export type NotificationDto = {
  id: string
  workspaceId: string | null
  type: NotificationType
  severity: NotificationSeverity
  title: string
  body: string
  actionUrl: string | null
  createdAt: string
  readAt: string | null
}

export type NotificationListDto = {
  items: NotificationDto[]
  unreadCount: number
}

export type NotificationPreferenceDto = {
  type: NotificationType
  emailEnabled: boolean
  inAppEnabled: boolean
  mandatory: boolean
}

export type NotificationPreferencesDto = {
  items: NotificationPreferenceDto[]
}

export type UpdateNotificationPreferenceDto = {
  emailEnabled: boolean
  inAppEnabled: boolean
}

export type AdminUserSearchDto = {
  id: string
  email: string
  displayName: string
  status: 'ACTIVE' | 'BLOCKED' | 'DELETED'
  platformRole: 'USER' | 'ADMIN' | 'SUPPORT'
  createdAt: string
}

export type AdminUserDetailDto = {
  user: {
    id: string
    email: string
    displayName: string
    firstName: string
    lastName: string | null
    locale: string
    timezone: string
    emailVerifiedAt: string | null
    status: 'ACTIVE' | 'BLOCKED' | 'DELETED'
    platformRole: 'USER' | 'ADMIN' | 'SUPPORT'
    createdAt: string
    updatedAt: string
  }
  memberships: Array<{
    workspaceId: string
    workspaceName: string
    workspaceStatus: WorkspaceStatus
    role: WorkspaceRole
    membershipStatus: WorkspaceMembershipStatus
    joinedAt: string | null
  }>
  sessions: Array<{
    id: string
    client: string
    deviceId: string
    userAgent: string
    createdAt: string
    lastUsedAt: string
    expiresAt: string
    revokedAt: string | null
    revokedReason: string | null
  }>
  audit: Array<{
    id: string
    action: string
    targetType: string
    targetId: string
    at: string
    requestId: string | null
    details: Record<string, string | number | boolean | null | string[]>
  }>
}

export type AdminWorkspaceSearchDto = {
  id: string
  name: string
  status: WorkspaceStatus
  isDemo: boolean
}

export type AdminSubscriptionSearchDto = {
  workspaceId: string
  id: string
  status: SubscriptionStatus
  planId: string | null
  providerSubscriptionId: string | null
}

export type AdminPaymentSearchDto = {
  workspaceId: string
  id: string
  providerPaymentId: string
  status: PaymentStatus
  amountMinor: number
  currency: 'RUB'
  createdAt: string
}

export type AdminIntegrationSearchDto = {
  workspaceId: string
  id: string
  providerKey: string
  displayName: string
  status: string
}

export type AdminSearchDto = {
  query: string
  users: AdminUserSearchDto[]
  workspaces: AdminWorkspaceSearchDto[]
  subscriptions: AdminSubscriptionSearchDto[]
  payments: AdminPaymentSearchDto[]
  integrations: AdminIntegrationSearchDto[]
}

export type AdminAuditEntryDto = {
  id: string
  actorId: string
  action: string
  targetType: string
  targetId: string
  at: string
  details: Record<string, string | number | boolean | null>
}

export type AdminActionReasonDto = {
  reason: string
}

export type AdminWorkspaceStatusChangeDto = AdminActionReasonDto & {
  status: 'active' | 'suspended'
}

export type AdminTrialExtensionDto = AdminActionReasonDto & {
  endsAt: string
}

export type AdminTemporaryEntitlementDto = AdminActionReasonDto & {
  key: EntitlementKey
  value: boolean | number
  endsAt: string
}

export type AdminSyncRetryDto = AdminActionReasonDto
export type AdminIntegrationDisableDto = AdminActionReasonDto
export type AdminEntitlementRefreshDto = AdminActionReasonDto
export type AdminWebhookRetryDto = AdminActionReasonDto

export type AdminWorkspaceStatusResultDto = {
  workspaceId: string
  status: 'active' | 'suspended'
}

export type AdminTrialExtensionResultDto = {
  workspaceId: string
  trial: TrialSnapshotDto
}

export type AdminTemporaryEntitlementResultDto = {
  grant: {
    id: string
    workspaceId: string
    key: EntitlementKey
    value: boolean | number
    sourceType: 'MANUAL'
    sourceId: string
    startsAt: string
    endsAt: string | null
    createdAt: string
  }
  values: EffectiveEntitlements
}

export type AdminSyncRetryResultDto = {
  jobId: string
  state: string
  coalesced: boolean
}

export type AdminWebhookRetryResultDto = {
  eventId: string
  processed: true
  attempts: number
}

export type AdminWorkspaceDetailDto = {
  workspace: {
    id: string
    name: string
    status: WorkspaceStatus
    isDemo: boolean
    baseCurrency: string
    timezone: string
    locale: string
  }
  members: TeamMemberDto[]
  trial: {
    status: 'NOT_STARTED' | 'TRIALING' | 'EXPIRED' | 'INELIGIBLE'
    startedAt: string | null
    endsAt: string | null
  }
  subscription: SubscriptionSnapshotDto | null
  currentPlan: {
    id: string
    code: PlanCode
    name: string
  } | null
  entitlements: EntitlementsDto
  integrations: Array<{
    id: string
    providerKey: string
    displayName: string
    status: string
    lastSyncAt: string | null
    lastErrorCode: string | null
  }>
  recentSync: Array<{
    id: string
    connectionId: string
    kind: string
    state: string
    startedAt: string
    finishedAt: string | null
    errorCode: string | null
  }>
  payments: Array<Omit<BillingPaymentDto, 'documentUrl'>>
  webhooks: Array<{
    id: string
    provider: string
    providerEventId: string
    type: string
    status: 'RECEIVED' | 'PROCESSED' | 'FAILED' | 'IGNORED'
    receivedAt: string
    processedAt: string | null
    errorCode: string | null
    attempts: number
  }>
  audit: AdminAuditEntryDto[]
}

export type BootstrapState =
  | 'REGISTERED_UNVERIFIED'
  | 'WORKSPACE_REQUIRED'
  | 'WORKSPACE_READY'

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

export type PricingPriceDto = {
  id: string
  currency: 'RUB'
  amountMinor: number
  billingPeriod: BillingPeriod
  activeFrom: string
}

export type PricingPlanDto = {
  id: string
  code: PlanCode
  name: string
  prices: PricingPriceDto[]
}

export type PricingCrmAddonDto = {
  id: string
  code: 'PLUS_1' | 'PLUS_3' | 'PLUS_5' | 'UP_TO_10'
  /** Additional CRM capacity on top of the one CRM included in every paid plan. */
  extraSlots: 1 | 3 | 5 | 9
  prices: PricingPriceDto[]
}

export type PricingCatalogDto = {
  plans: PricingPlanDto[]
  crmAddons: PricingCrmAddonDto[]
}

export type BillingCheckoutCreateDto = {
  planCode: PlanCode
  billingPeriod: BillingPeriod
  /** Extra paid CRM slots; every paid plan already includes one CRM. */
  addons: { crmSlots: 0 | 1 | 3 | 5 | 9 }
}

export type BillingCheckoutDto = {
  id: string
  status: CheckoutAttemptStatus
  amountMinor: number
  currency: 'RUB'
  redirectUrl: string | null
  expiresAt: string | null
}

export type BillingPaymentDto = {
  id: string
  providerPaymentId: string
  providerInvoiceId: string | null
  amountMinor: number
  currency: 'RUB'
  status: PaymentStatus
  refundedAmountMinor: number
  documentUrl: string | null
  createdAt: string
  paidAt: string | null
  failedAt: string | null
}

export type BillingPaymentsDto = {
  payments: BillingPaymentDto[]
}

export type BillingPaymentMethodDto = {
  kind: 'card' | 'bank' | 'provider'
  label: string
  brand: string | null
  last4: string | null
  expiresAt: string | null
}

export type BillingChangePlanDto = BillingCheckoutCreateDto & {
  keepIntegrationIds: string[]
}

export type BillingSubscriptionChangeDto = {
  id: string
  mode: SubscriptionChangeMode
  status: SubscriptionChangeStatus
  targetPlanId: string
  targetTotalCrmSlots: number
  effectiveAt: string | null
}

export type BillingPendingChangeDto = BillingSubscriptionChangeDto & {
  targetPlan: {
    id: string
    code: PlanCode
    name: string
  } | null
}

export type BillingSummaryDto = {
  providerConfigured: boolean
  subscription: SubscriptionSnapshotDto | null
  currentPlan: {
    id: string
    code: PlanCode
    name: string
  } | null
  currentPrice: PricingPriceDto | null
  amountMinor: number | null
  currency: 'RUB'
  nextChargeAt: string | null
  crm: {
    included: number
    purchasedTotal: number
    extraPurchased: number
    used: number
  }
  paymentMethod: BillingPaymentMethodDto | null
  pendingChange: BillingPendingChangeDto | null
}

export type SubscriptionSnapshotDto = {
  id: string
  status: SubscriptionStatus
  planId: string | null
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  trialStart: string | null
  trialEnd: string | null
  cancelAtPeriodEnd: boolean
}

export type EntitlementsDto = {
  accessMode: AccessMode
  values: EffectiveEntitlements
}

export type TrialSnapshotDto = {
  status: TrialStatus
  startedAt: string | null
  endsAt: string | null
  daysRemaining: number | null
}

export type OnboardingProgressDto = {
  workspaceId: string
  currentStep: OnboardingStep
  selectedProvider: string | null
  connectionCompleted: boolean
  mappingCompleted: boolean
  statusesCompleted: boolean
  initialSyncCompleted: boolean
  completedAt: string | null
  updatedAt: string
}

export type BootstrapDto = {
  user: UserDto
  state: BootstrapState
  organizations: WorkspaceSummaryDto[]
  organization: WorkspaceSummaryDto | null
  membership: BootstrapMembershipDto | null
  entitlements: EntitlementsDto | null
  /** Filled by later blueprint phases without adding extra startup requests. */
  subscription: SubscriptionSnapshotDto | null
  trial: TrialSnapshotDto | null
  onboarding: OnboardingProgressDto | null
  notifications: { unreadCount: number } | null
}

export type AuthConfigDto = {
  registrationOpen: boolean
  /** Local development only; production never offers the demo workspace. */
  demoAvailable: boolean
}

export type RegisterDto = {
  email: string
  password: string
  firstName?: string
  lastName?: string
  /** Deprecated compatibility field for existing Desktop clients. */
  displayName?: string
}
export type LoginDto = { email: string; password: string }
export type RefreshDto = { refreshToken: string }
export type VerifyEmailDto = { token: string }
export type PasswordResetRequestDto = { email: string }
export type PasswordResetConfirmDto = { token: string; password: string }

/**
 * The refresh token is returned once per rotation. Desktop keeps it only in the OS credential
 * store (never localStorage); the access token lives in memory.
 */
export type AuthSessionDto = {
  sessionId: string
  accessToken: string
  accessExpiresAt: string
  refreshToken: string
  refreshExpiresAt: string
  user: UserDto
  emailVerificationRequired: boolean
}

export type RegistrationResultDto = AuthSessionDto & {
  verificationDelivery: 'sent' | 'pending'
}

export type VerifyEmailResultDto = {
  verified: true
  user: UserDto
}

export type AuthAcceptedDto = { accepted: true }

export type AuthDeviceSessionDto = {
  id: string
  client: string
  deviceId: string
  userAgent: string
  createdAt: string
  lastUsedAt: string
  expiresAt: string
  revokedAt: string | null
  current: boolean
}

export type AuthSessionsDto = {
  sessions: AuthDeviceSessionDto[]
}

export type DashboardWidgetLayoutDto = DashboardWidgetLayout
export type DashboardLayoutDto = DashboardLayout
export type DashboardLayoutResponseDto = { layout: DashboardLayoutDto | null }
export type UpdateDashboardLayoutDto = Omit<DashboardLayout, 'updatedAt'>

export type TeamMemberDto = {
  userId: string
  email: string | null
  displayName: string
  role: WorkspaceRole
  status: WorkspaceMembershipStatus
  joinedAt: string | null
}

export type TeamInviteDto = {
  id: string
  email: string
  role: 'admin' | 'member'
  expiresAt: string
  createdAt: string
}

export type TeamDto = {
  members: TeamMemberDto[]
  invites: TeamInviteDto[]
  capacity: {
    used: number
    pending: number
    max: number
  }
}

export type UpdateTeamMemberDto = {
  role?: 'admin' | 'member'
  status?: 'active' | 'suspended'
}

export type CreateWorkspaceInviteDto = {
  email: string
  role: 'admin' | 'member'
}

export type WorkspaceInviteCreatedDto = {
  invite: TeamInviteDto
  delivery: 'sent' | 'pending'
}

export type AcceptWorkspaceInviteDto = { token: string }

export type WorkspaceInviteAcceptedDto = {
  workspaceId: string
  role: 'admin' | 'member'
}

export type CreateWorkspaceDto = {
  name: string
  baseCurrency: string
  timezone: string
  expectedBusinessSources: number
}

export type UpdateWorkspaceDto = {
  name?: string
  baseCurrency?: string
  timezone?: string
  locale?: string
  expectedBusinessSources?: number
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
  { kind: 'bearer' } | { kind: 'api_key_header'; headerName: string } | { kind: 'basic' }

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
