import {
  PLAN_CODES,
  type BillingPeriod,
  type BillingReader,
  type PlanCode,
  type SubscriptionAccessState,
  type SubscriptionStatus,
} from '@aera/domain'
import { and, eq } from 'drizzle-orm'
import { planPrices, plans, subscriptionItems, subscriptions } from './billing-schema'
import type { AeraDatabase } from './store'

const isoOrNull = (value: string | null): string | null =>
  value === null ? null : new Date(value).toISOString()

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
        subscriptionId: subscriptions.id,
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
      })
      .from(subscriptions)
      .leftJoin(plans, eq(plans.id, subscriptions.planId))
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

    const [basePriceRow] = await this.db
      .select({
        amountMinor: planPrices.amountMinor,
        currency: planPrices.currency,
        billingPeriod: planPrices.billingPeriod,
      })
      .from(subscriptionItems)
      .innerJoin(planPrices, eq(subscriptionItems.planPriceId, planPrices.id))
      .where(
        and(
          eq(subscriptionItems.subscriptionId, row.subscriptionId),
          eq(subscriptionItems.type, 'BASE_PLAN'),
        ),
      )
      .limit(1)

    if (basePriceRow && basePriceRow.currency !== 'RUB')
      throw new Error(`Unsupported subscription currency: ${basePriceRow.currency}`)

    const [slotRow] = await this.db
      .select({ quantity: subscriptionItems.quantity })
      .from(subscriptionItems)
      .where(
        and(
          eq(subscriptionItems.subscriptionId, row.subscriptionId),
          eq(subscriptionItems.type, 'CRM_SLOT'),
        ),
      )
      .limit(1)

    return {
      plan,
      status: row.status,
      currentPeriodStart: isoOrNull(row.currentPeriodStart),
      currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
      trialStart: isoOrNull(row.trialStart),
      trialEnd: isoOrNull(row.trialEnd),
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
      canceledAt: isoOrNull(row.canceledAt),
      basePrice: basePriceRow
        ? {
            amountMinor: basePriceRow.amountMinor,
            currency: 'RUB',
            billingPeriod: basePriceRow.billingPeriod,
          }
        : null,
      integrationSlotQuantity: slotRow?.quantity ?? 0,
    }
  }
}
