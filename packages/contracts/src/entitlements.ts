import type {
  EffectiveAccessMode,
  EffectiveAccessReason,
  EffectiveAccessSource,
  ProductAccessState,
  SubscriptionStatus,
} from '@aera/domain'

/**
 * Dedicated public projection of paid/no-card-free product access for one workspace.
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
  /**
   * Revenue Control does not freeze an active workspace because a trial/payment clock ended.
   * Suspension/deletion is owned by workspace status and plan quotas are enforced separately.
   */
  frozen: boolean
  productAccess: ProductAccessState
}
