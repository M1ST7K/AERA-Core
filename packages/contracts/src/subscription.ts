import type {
  AiRequestUsage,
  BillingPeriod,
  PlanCode,
  SubscriptionStatus,
  WorkspaceEntitlements,
} from '@aera/domain'
import type { RevenueControlCheckoutDto } from './revenue-control'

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
      currency: 'RUB' | 'USD'
      billingPeriod: BillingPeriod
      /** Price list the plan was bought from; terms (credits, sources, seats) follow it. */
      catalogVersion?: '2026-10' | '2026-11' | '2026-12'
    } | null
    integrationSlotQuantity: number
    aiRequestPackQuantity: number
    /** Credits in each held AI pack, or null without packs. */
    aiRequestPackUnit?: number | null
  } | null
  limits: WorkspaceEntitlements
  /** AI requests of the current metering period; null when metering is not configured. */
  aiRequests: AiRequestUsage | null
  /**
   * Revenue Control checkout authority. Clients must use this field, not `paymentsEnabled`, to
   * decide whether a new checkout may be started. Null means the authority is unavailable.
   */
  checkout: RevenueControlCheckoutDto | null
  /**
   * Historical UI compatibility only. It may describe an old payment integration and must never
   * enable Revenue Control checkout.
   */
  paymentsEnabled: boolean
}
