import type {
  EffectiveAccessMode,
  EffectiveAccessReason,
  EffectiveAccessSource,
  SubscriptionStatus,
} from '@aera/domain'

/**
 * Dedicated public projection of commercial/trial access for one workspace.
 * Capability quotas, RBAC and provider/payment identities are intentionally not part of this DTO.
 */
export type WorkspaceEntitlementsDto = {
  workspaceId: string
  effectiveAccess: {
    mode: EffectiveAccessMode
    reason: EffectiveAccessReason
    source: EffectiveAccessSource
    effectiveUntil: string | null
    subscriptionStatus: SubscriptionStatus | null
  }
}
