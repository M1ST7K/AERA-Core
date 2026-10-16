import {
  PLAN_CODES,
  type BillingPeriod,
  type BillingReader,
  type PlanCode,
  type SubscriptionAccessState,
  type SubscriptionStatus,
} from '@aera/domain'
import { and, eq } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { planPrices, plans, subscriptionItems, subscriptions } from './billing-schema'
import type { AeraDatabase } from './store'

const isoOrNull = (value: string | null): string | null =>
  value === null ? null : new Date(value).toISOString()

const baseItems = alias(subscriptionItems, 'subscription_base_items')
const slotItems = alias(subscriptionItems, 'subscription_slot_items')
const basePlanPrices = alias(planPrices, 'subscription_base_plan_prices')

export type SubscriptionOverviewState = {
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
}

/** Read-only billing projection. Provider/payment identifiers never leave this adapter. */
export class DrizzleBillingReader implements BillingReader {
  constructor(private readonly db: AeraDatabase) {}

  async getSubscriptionAccess(workspaceId: string): Promise<SubscriptionAccessState | undefined> {
    const [row] = await this.db
      .select({
        workspaceId: subscriptions.workspaceId,
        status: subscriptions.status,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
      })
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, workspaceId))
      .limit(1)

    return row
      ? {
          workspaceId: row.workspaceId,
          status: row.status,
          currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
        }
      : undefined
  }

  async getSubscriptionOverview(workspaceId: string): Promise<SubscriptionOverviewState | null> {
    const [row] = await this.db
      .select({
        planId: subscriptions.planId,
        status: subscriptions.status,
        currentPeriodStart: subscriptions.currentPeriodStart,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
        trialStart: subscriptions.trialStart,
        trialEnd: subscriptions.trialEnd,
        cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
        canceledAt: subscriptions.canceledAt,
        planCode: plans.code,
        planName: plans.name,
        baseAmountMinor: basePlanPrices.amountMinor,
        baseCurrency: basePlanPrices.currency,
        baseBillingPeriod: basePlanPrices.billingPeriod,
        slotQuantity: slotItems.quantity,
      })
      .from(subscriptions)
      .leftJoin(plans, eq(plans.id, subscriptions.planId))
      .leftJoin(
        baseItems,
        and(
          eq(baseItems.subscriptionId, subscriptions.id),
          eq(baseItems.workspaceId, subscriptions.workspaceId),
          eq(baseItems.type, 'BASE_PLAN'),
        ),
      )
      .leftJoin(basePlanPrices, eq(basePlanPrices.id, baseItems.planPriceId))
      .leftJoin(
        slotItems,
        and(
          eq(slotItems.subscriptionId, subscriptions.id),
          eq(slotItems.workspaceId, subscriptions.workspaceId),
          eq(slotItems.type, 'CRM_SLOT'),
        ),
      )
      .where(eq(subscriptions.workspaceId, workspaceId))
      .limit(1)

    if (!row) return null
    if (row.planId !== null && (row.planCode === null || row.planName === null))
      throw new Error('Subscription references a missing billing plan')

    let plan: SubscriptionOverviewState['plan'] = null
    if (row.planCode !== null && row.planName !== null) {
      if (!PLAN_CODES.includes(row.planCode as PlanCode))
        throw new Error(`Unknown billing plan code: ${row.planCode}`)
      plan = { code: row.planCode as PlanCode, name: row.planName }
    }

    const hasAnyBasePriceField =
      row.baseAmountMinor !== null || row.baseCurrency !== null || row.baseBillingPeriod !== null
    const hasCompleteBasePrice =
      row.baseAmountMinor !== null && row.baseCurrency !== null && row.baseBillingPeriod !== null
    if (hasAnyBasePriceField && !hasCompleteBasePrice)
      throw new Error('Subscription base price projection is incomplete')
    if (row.baseCurrency !== null && row.baseCurrency !== 'RUB')
      throw new Error(`Unsupported subscription currency: ${row.baseCurrency}`)

    return {
      plan,
      status: row.status,
      currentPeriodStart: isoOrNull(row.currentPeriodStart),
      currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
      trialStart: isoOrNull(row.trialStart),
      trialEnd: isoOrNull(row.trialEnd),
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
      canceledAt: isoOrNull(row.canceledAt),
      basePrice: hasCompleteBasePrice
        ? {
            amountMinor: row.baseAmountMinor,
            currency: 'RUB',
            billingPeriod: row.baseBillingPeriod,
          }
        : null,
      integrationSlotQuantity: row.slotQuantity ?? 0,
    }
  }
}
