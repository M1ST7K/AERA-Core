import type {
  AiRequestUsage,
  BillingPeriod,
  PlanCode,
  SubscriptionStatus,
  WorkspaceEntitlements,
} from '@aera/domain'

/**
 * Safe account-facing view of one workspace subscription.
 * Provider customer/subscription/payment identifiers are deliberately excluded.
 */
export type WorkspaceSubscriptionDto = {
  workspaceId: string
  subscription: {
    plan: { code: PlanCode; name: string } | null
    status: SubscriptionStatus
    currentPeriodStart: string | null
    currentPeriodEnd: string | null
    trialStart: string | null
    trialEnd: string | null
    cancelAtPeriodEnd: boolean
    canceledAt: string | null
    basePrice: {
      amountMinor: number
      currency: 'RUB'
      billingPeriod: BillingPeriod
    } | null
    integrationSlotQuantity: number
    aiRequestPackQuantity: number
  } | null
  limits: WorkspaceEntitlements
  /** AI requests of the current metering period; null when metering is not configured. */
  aiRequests: AiRequestUsage | null
  /** True when a payment provider is configured and checkout can start. */
  paymentsEnabled: boolean
}
