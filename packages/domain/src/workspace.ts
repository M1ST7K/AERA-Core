import type { WorkspaceRole } from './authorization'
import type { ConnectionCategory, ConnectorCapabilities } from './capabilities'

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

export type WorkspaceInvite = {
  id: string
  workspaceId: string
  email: string
  role: Exclude<WorkspaceRole, 'owner'>
  tokenHash: string
  expiresAt: string
  acceptedAt: string | null
  revokedAt: string | null
  createdBy: string
  createdAt: string
}

export type WorkspaceInviteInput = WorkspaceInvite

export type WorkspaceInviteClaimResult =
  | { outcome: 'CREATED' | 'REPLACED'; invite: WorkspaceInvite }
  | { outcome: 'LIMIT_EXCEEDED' | 'WORKSPACE_INACTIVE' }

export type WorkspaceInviteAcceptResult =
  | { outcome: 'ACCEPTED'; invite: WorkspaceInvite; membership: WorkspaceMembership }
  | {
      outcome:
        | 'NOT_FOUND'
        | 'EXPIRED'
        | 'REVOKED'
        | 'ALREADY_ACCEPTED'
        | 'EMAIL_MISMATCH'
        | 'ALREADY_MEMBER'
        | 'LIMIT_EXCEEDED'
        | 'WORKSPACE_INACTIVE'
    }

export type WorkspaceMembershipInput = Pick<
  WorkspaceMembership,
  'workspaceId' | 'userId' | 'role'
> &
  Partial<Pick<WorkspaceMembership, 'id' | 'status' | 'invitedAt' | 'joinedAt' | 'createdAt'>>

export type WorkspaceMembershipUpdate = {
  role?: Exclude<WorkspaceRole, 'owner'>
  status?: Extract<WorkspaceMembershipStatus, 'active' | 'suspended'>
}

/**
 * Business sources consume one of the (entitlement-limited) slots.
 * Auxiliary sources (web analytics, AERA tracking, ad spend) never do (blueprint §44).
 */
export type ConnectionKind = 'business' | 'auxiliary'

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

export function assertCanAddBusinessConnection(
  workspace: Workspace,
  existing: readonly Connection[],
  maxBusinessConnections = workspace.entitlements.maxBusinessConnections,
): void {
  const used = existing.filter(
    (c) =>
      c.workspaceId === workspace.id && c.kind === 'business' && c.health.status !== 'disconnected',
  ).length
  assertBusinessSourceSlotAvailable(used, maxBusinessConnections)
}
