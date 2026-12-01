import type { WorkspaceRole } from './authorization'
import type { ConnectionCategory, ConnectorCapabilities } from './capabilities'
import type { ClientRiskRules } from './client-risk'

export type WorkspaceStatus = 'active' | 'suspended' | 'deleted'

export type WorkspaceEntitlements = {
  maxBusinessConnections: number
  maxUsers: number
  maxLocations: number
  historyDays: number
  aiEnabled: boolean
  advancedInsights: boolean
  exportEnabled: boolean
}

export const MVP_ENTITLEMENTS: WorkspaceEntitlements = {
  maxBusinessConnections: 3,
  maxUsers: 5,
  maxLocations: 3,
  historyDays: 90,
  aiEnabled: false,
  advancedInsights: false,
  exportEnabled: false,
}

export type Workspace = {
  id: string
  name: string
  /** Optional on legacy/test input; stores normalize missing status to active. */
  status?: WorkspaceStatus
  baseCurrency: string
  timezone: string
  locale: string
  /** Demo workspaces are fictional and must never mix with production data (blueprint §82). */
  isDemo: boolean
  entitlements: WorkspaceEntitlements
  /**
   * How many business systems the owner expects to connect (onboarding choice, editable).
   * Planning only: the entitlement above stays the enforced limit.
   */
  expectedBusinessSources?: number
  /** Owner's line of business (company settings); absent until chosen. */
  industry?: WorkspaceIndustry
  /** How the owner reads their reports (company settings); absent until chosen. */
  reportingPeriod?: WorkspaceReportingPeriod
  /** Cross-source reconciliation alert threshold, 1–100 %; absent means the default (20 %). */
  reconciliationThresholdPercent?: number
  /**
   * Payment source shown first on the home revenue card: `all` or a connection id. Absent until
   * the owner chooses; the reader then falls back to a default.
   */
  mainRevenueSource?: string
  /** CAC targets by deterministic attribution channel, in base-currency minor units. */
  cacChannelPlans?: Readonly<Record<string, number>>
  /** Configurable thresholds that deterministically move clients between lifecycle risk states. */
  clientRiskRules?: Partial<ClientRiskRules>
}

export const CAC_CHANNEL_PLAN_LIMITS = { maxChannels: 100, maxKeyLength: 120 } as const
const FORBIDDEN_CAC_CHANNEL_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/**
 * CAC plans are a bounded map of deterministic attribution channel keys to positive money
 * amounts in the workspace base currency. Reject prototype keys and control characters because
 * the map crosses JSON/API boundaries and is later materialized as ordinary JavaScript objects.
 */
export function isValidCacChannelPlans(value: unknown): value is Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > CAC_CHANNEL_PLAN_LIMITS.maxChannels) return false
  return entries.every(([channelKey, targetMinor]) => {
    if (
      channelKey.length === 0 ||
      channelKey.length > CAC_CHANNEL_PLAN_LIMITS.maxKeyLength ||
      channelKey !== channelKey.trim() ||
      FORBIDDEN_CAC_CHANNEL_KEYS.has(channelKey) ||
      Array.from(channelKey).some((character) => {
        const code = character.charCodeAt(0)
        return code < 0x20 || code === 0x7f
      })
    )
      return false
    return Number.isSafeInteger(targetMinor) && (targetMinor as number) > 0
  })
}

export const WORKSPACE_INDUSTRIES = [
  'it_software',
  'services',
  'retail',
  'ecommerce',
  'finance',
  'real_estate',
  'other',
] as const
export type WorkspaceIndustry = (typeof WORKSPACE_INDUSTRIES)[number]

export const WORKSPACE_REPORTING_PERIODS = [
  'calendar_month',
  'rolling_30',
  'calendar_quarter',
] as const
export type WorkspaceReportingPeriod = (typeof WORKSPACE_REPORTING_PERIODS)[number]

export function isWorkspaceIndustry(value: unknown): value is WorkspaceIndustry {
  return typeof value === 'string' && (WORKSPACE_INDUSTRIES as readonly string[]).includes(value)
}

export function isWorkspaceReportingPeriod(value: unknown): value is WorkspaceReportingPeriod {
  return (
    typeof value === 'string' && (WORKSPACE_REPORTING_PERIODS as readonly string[]).includes(value)
  )
}

export const MIN_EXPECTED_BUSINESS_SOURCES = 1

export function isValidExpectedBusinessSources(
  value: unknown,
  entitlements: WorkspaceEntitlements,
): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_EXPECTED_BUSINESS_SOURCES &&
    value <= entitlements.maxBusinessConnections
  )
}

export type WorkspaceMembershipStatus = 'invited' | 'active' | 'suspended'

export type WorkspaceMembership = {
  id: string
  workspaceId: string
  userId: string
  role: WorkspaceRole
  status: WorkspaceMembershipStatus
  invitedAt: string | null
  joinedAt: string | null
  createdAt: string
}

/**
 * An email invitation to join a workspace for someone who may not have an AERA account yet.
 * Only a hash of the link token is stored; the raw token exists only in the email.
 */
export type WorkspaceInvite = {
  id: string
  workspaceId: string
  /** Normalized email the invite is bound to; only that account can accept it. */
  email: string
  role: Exclude<WorkspaceRole, 'owner'>
  invitedBy: string
  createdAt: string
  expiresAt: string
  acceptedAt: string | null
  revokedAt: string | null
}

/** Pending = neither accepted nor revoked and not yet expired; it holds a seat until then. */
export function isInvitePending(invite: WorkspaceInvite, at: Date): boolean {
  return !invite.acceptedAt && !invite.revokedAt && Date.parse(invite.expiresAt) > at.getTime()
}

export type WorkspaceMembershipInput = Pick<
  WorkspaceMembership,
  'workspaceId' | 'userId' | 'role'
> &
  Partial<Pick<WorkspaceMembership, 'id' | 'status' | 'invitedAt' | 'joinedAt' | 'createdAt'>>

/**
 * Business sources consume one of the (entitlement-limited) slots, except payment-only sources
 * (see `occupiesSourceSlot`). Auxiliary sources (web analytics, AERA tracking, ad spend) never do
 * (blueprint §44).
 */
export type ConnectionKind = 'business' | 'auxiliary'

/**
 * Capabilities that make a source a business system. A source declaring none of them (an ad
 * cabinet or another marketing-facts source, web analytics) is auxiliary and never takes a slot.
 */
const BUSINESS_CAPABILITIES = [
  'customers',
  'leads',
  'opportunities',
  'bookings',
  'orders',
  'outcomes',
  'payments',
  'products',
  'externalTasks',
  'services',
  'staff',
  'locations',
] as const satisfies ReadonlyArray<keyof ConnectorCapabilities>

/**
 * Business capabilities that make a source a business system (CRM, ERP, booking or commerce
 * platform) for the plan limit. `payments` is not among them: a source that only reports money
 * movement (a bank statement, an acquiring account) is still a business source for analytics,
 * but it does not occupy one of the entitlement-limited slots.
 */
export const SOURCE_SLOT_CAPABILITIES = BUSINESS_CAPABILITIES.filter(
  (key): key is Exclude<(typeof BUSINESS_CAPABILITIES)[number], 'payments'> => key !== 'payments',
)

/** Declares payments and no other business capability (a bank statement, an acquiring account). */
export function isPaymentOnlySource(capabilities: ConnectorCapabilities): boolean {
  return (
    capabilities.payments === true &&
    !SOURCE_SLOT_CAPABILITIES.some((key) => capabilities[key] === true)
  )
}

/**
 * The single rule for the business-source plan limit: a business connection occupies a slot
 * unless it is payment-only. `kind` itself is unchanged, so analytics still treats a
 * payment-only source as a business source. Persistence repeats this predicate atomically.
 */
export function occupiesSourceSlot(connection: Pick<Connection, 'kind' | 'capabilities'>): boolean {
  return connection.kind === 'business' && !isPaymentOnlySource(connection.capabilities)
}

export function connectionKindFor(capabilities: ConnectorCapabilities): ConnectionKind {
  const business = BUSINESS_CAPABILITIES.some((key) => capabilities[key])
  const auxiliary =
    capabilities.adSpend || capabilities.marketingPerformance || capabilities.webSessions
  return !business && auxiliary ? 'auxiliary' : 'business'
}

export const CONNECTION_STATUSES = [
  'healthy',
  'degraded',
  'action_required',
  'syncing',
  'rate_limited',
  'disconnected',
] as const
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number]

export type ConnectionHealth = {
  status: ConnectionStatus
  lastApiSuccessAt?: string
  lastWebhookAt?: string
  lastIncrementalSyncAt?: string
  lastReconciliationAt?: string
  tokenExpiresAt?: string
  errorCount: number
  lastErrorCode?: string
}

export type Connection = {
  id: string
  workspaceId: string
  kind: ConnectionKind
  /** 1-based user-configurable ordering. Not a type: slot 1 is not "the CRM". */
  position: number
  providerKey: string
  providerVersion: string
  displayName: string
  /** Human account descriptor, e.g. "Sales — Branch B". Connections are never keyed by provider. */
  accountDescriptor: string
  /** Provider-verified immutable secret-free account/dataset identity; absent until verified. */
  sourceIdentity?: string
  category: ConnectionCategory
  capabilities: ConnectorCapabilities
  health: ConnectionHealth
  createdAt: string
  /**
   * Non-secret, connector-validated configuration (e.g. base URL and resource definitions of a
   * user-configured API). Credentials never live here; they are sealed in the vault.
   */
  config?: Readonly<Record<string, unknown>>
}

/**
 * When the connection last brought data: the later of the last incremental sync and the last
 * webhook. Taking the sync time first would call a source stale while its webhooks are fresh.
 */
export function lastDataAt(health: ConnectionHealth): string | null {
  const times = [health.lastIncrementalSyncAt, health.lastWebhookAt].filter(
    (t): t is string => typeof t === 'string' && Number.isFinite(Date.parse(t)),
  )
  if (times.length === 0) return null
  return times.reduce((latest, t) => (Date.parse(t) > Date.parse(latest) ? t : latest))
}

/**
 * A source AERA cannot pull from (forms, call webhooks): it only pushes events. Silence there
 * means no new leads or calls, not stale data, and «sync now» is impossible for it.
 */
export function isEventOnlyConnection(connection: Pick<Connection, 'capabilities'>): boolean {
  return !connection.capabilities.polling && !connection.capabilities.incrementalSync
}

/** Data older than `maxAgeSeconds` on a source AERA pulls from. Event-only sources are never stale. */
export function isConnectionDataStale(
  connection: Pick<Connection, 'capabilities' | 'health'>,
  now: Date,
  maxAgeSeconds: number,
): boolean {
  if (isEventOnlyConnection(connection)) return false
  const last = lastDataAt(connection.health)
  return !last || now.getTime() - Date.parse(last) > maxAgeSeconds * 1000
}

/** Statuses that make metrics fed by this connection untrustworthy. */
export function isConnectionDegrading(status: ConnectionStatus): boolean {
  return status !== 'healthy' && status !== 'syncing'
}

export class EntitlementError extends Error {
  readonly code = 'ENTITLEMENT_EXCEEDED'
}

export function assertBusinessSourceSlotAvailable(used: number, max: number): void {
  if (used >= max) {
    throw new EntitlementError(`Business source limit reached (${used}/${max})`)
  }
}

/** Next 1-based business position; ignores auxiliary connections. */
export function nextBusinessConnectionPosition(
  existingBusinessPositions: readonly number[],
): number {
  return (existingBusinessPositions.length === 0 ? 0 : Math.max(...existingBusinessPositions)) + 1
}

/**
 * Asserts that one more slot-occupying source fits the plan. Callers check `occupiesSourceSlot`
 * for the new source first: a payment-only source never needs a free slot.
 */
export function assertCanAddBusinessConnection(
  workspace: Workspace,
  existing: readonly Connection[],
): void {
  const used = existing.filter(
    (c) =>
      c.workspaceId === workspace.id && occupiesSourceSlot(c) && c.health.status !== 'disconnected',
  ).length
  assertBusinessSourceSlotAvailable(used, workspace.entitlements.maxBusinessConnections)
}
