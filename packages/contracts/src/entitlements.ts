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
export type WorkspaceTrialDto = {
  startedAt: string
  endsAt: string
  remainingMs: number
  resetsOnReconnect: false
}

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
   * True only for an unpaid expired registration trial (FrozenGate / BLOCKED). Failed-payment
   * recovery stays READ_ONLY and does not freeze product data.
   */
  frozen: boolean
  productAccess: ProductAccessState
  /** Present after a registration grant, including after expiry. Absent on demo/legacy workspaces. */
  trial?: WorkspaceTrialDto
  /** After an unpaid trial: the owner must verify a phone (Telegram bot) to continue on Free. */
  freePlanStep?: 'VERIFY_PHONE'
}
