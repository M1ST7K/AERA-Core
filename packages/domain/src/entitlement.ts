import type { SubscriptionStatus } from './billing'
import type { TrialStatus } from './trial'
import type { WorkspaceEntitlements, WorkspaceStatus } from './workspace'

export const BOOLEAN_ENTITLEMENT_KEYS = [
  'analytics.dashboard',
  'analytics.advanced',
  'exports.enabled',
  'api.enabled',
  'ai.enabled',
  'history.unlimited',
] as const

export const NUMBER_ENTITLEMENT_KEYS = [
  'crm.integrations.max',
  'team.maxMembers',
  'locations.max',
  'history.days',
] as const

export type BooleanEntitlementKey = (typeof BOOLEAN_ENTITLEMENT_KEYS)[number]
export type NumberEntitlementKey = (typeof NUMBER_ENTITLEMENT_KEYS)[number]
export type EntitlementKey = BooleanEntitlementKey | NumberEntitlementKey

export const ENTITLEMENT_SOURCE_TYPES = [
  'PLAN',
  'ADDON',
  'TRIAL',
  'PROMOTION',
  'MANUAL',
  'ENTERPRISE_AGREEMENT',
] as const
export type EntitlementSourceType = (typeof ENTITLEMENT_SOURCE_TYPES)[number]

export type EntitlementGrant = {
  id: string
  workspaceId: string
  key: EntitlementKey
  value: boolean | number
  sourceType: EntitlementSourceType
  sourceId: string
  startsAt: string
  endsAt: string | null
  createdAt: string
}

export type EffectiveEntitlements = {
  'analytics.dashboard': boolean
  'analytics.advanced': boolean
  'crm.integrations.max': number
  'exports.enabled': boolean
  'team.maxMembers': number
  'locations.max': number
  'history.days': number
  'api.enabled': boolean
  'ai.enabled': boolean
  'history.unlimited': boolean
}

export const SAFE_ENTITLEMENT_DEFAULTS: EffectiveEntitlements = {
  'analytics.dashboard': false,
  'analytics.advanced': false,
  'crm.integrations.max': 0,
  'exports.enabled': false,
  'team.maxMembers': 1,
  'locations.max': 1,
  'history.days': 30,
  'api.enabled': false,
  'ai.enabled': false,
  'history.unlimited': false,
}

export function legacyWorkspaceEntitlements(
  legacy: WorkspaceEntitlements,
): EffectiveEntitlements {
  return {
    'analytics.dashboard': true,
    'analytics.advanced': legacy.advancedInsights,
    'crm.integrations.max': legacy.maxBusinessConnections,
    'exports.enabled': legacy.exportEnabled,
    'team.maxMembers': legacy.maxUsers,
    'locations.max': legacy.maxLocations,
    'history.days': legacy.historyDays,
    'api.enabled': false,
    'ai.enabled': legacy.aiEnabled,
    'history.unlimited': false,
  }
}

export const ACCESS_MODES = ['FULL', 'READ_ONLY', 'BLOCKED'] as const
export type AccessMode = (typeof ACCESS_MODES)[number]

export type AccessModeInput = {
  workspaceStatus: WorkspaceStatus
  trialStatus: TrialStatus
  subscriptionStatus: SubscriptionStatus | null
  commerciallyExempt?: boolean
}
