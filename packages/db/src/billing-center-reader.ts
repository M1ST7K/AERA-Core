import {
  PLAN_CODES,
  type BillingPeriod,
  type CheckoutAttemptStatus,
  type PaymentStatus,
  type PlanCode,
  type SubscriptionStatus,
} from '@aera/domain'
import { and, asc, desc, eq, gt, isNull, lte, or } from 'drizzle-orm'
import {
  checkoutAttempts,
  integrationSlotPrices,
  payments,
  planPrices,
  plans,
  subscriptionItems,
  subscriptions,
} from './billing-schema'
import type { AeraDatabase } from './store'

export type BillingCenterPriceRead = {
  amountMinor: number
  currency: 'RUB'
  billingPeriod: BillingPeriod
}

export type BillingCenterReadModel = {
  workspaceId: string
  subscription: {
    status: SubscriptionStatus
    plan: { code: PlanCode; name: string } | null
    currentPeriodStart: string | null
    currentPeriodEnd: string | null
    cancelAtPeriodEnd: boolean
    canceledAt: string | null
    basePlanPrice: BillingCenterPriceRead | null
    integrationSlots: {
      quantity: number
      unitPrice: BillingCenterPriceRead
    } | null
  } | null
  catalog: {
    plans: Array<{
      code: PlanCode
      name: string
      price: BillingCenterPriceRead
    }>
    integrationSlotUnitPrice: BillingCenterPriceRead | null
  }
  openCheckout: {
    checkoutId: string
    status: Extract<CheckoutAttemptStatus, 'CREATED' | 'PROVIDER_PENDING'>
    planCode: PlanCode
    integrationSlotQuantity: number
    amountMinor: number
    currency: 'RUB'
    confirmationUrl: string | null
    createdAt: string
    updatedAt: string
  } | null
  latestPayment: {
    status: PaymentStatus
    amountMinor: number
    currency: 'RUB'
    refundedAmountMinor: number
    paidAt: string | null
    createdAt: string
    updatedAt: string
  } | null
}

export class BillingCenterReaderError extends Error {
  readonly code = 'BILLING_CENTER_DATA_INVALID'

  constructor(message: string) {
    super(message)
    this.name = 'BillingCenterReaderError'
  }
}

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function planCode(value: string): PlanCode {
  if (!PLAN_CODES.includes(value as PlanCode))
    throw new BillingCenterReaderError(`Unknown billing plan code: ${value}`)
  return value as PlanCode
}

function price(value: {
  amountMinor: number
  currency: string
  billingPeriod: BillingPeriod
}): BillingCenterPriceRead {
  if (value.currency !== 'RUB' || !Number.isInteger(value.amountMinor) || value.amountMinor <= 0)
    throw new BillingCenterReaderError('Invalid billing price row')
  return {
    amountMinor: value.amountMinor,
    currency: 'RUB',
    billingPeriod: value.billingPeriod,
  }
}

/**
 * Read-only Billing Center projection over canonical billing tables.
 * Provider customer/subscription/payment identities are intentionally never returned.
 */
export class DrizzleBillingCenterReader {
  constructor(private readonly db: AeraDatabase) {}

  async getWorkspaceBillingCenter(workspaceId: string, at: Date): Promise<BillingCenterReadModel> {
    const atIso = at.toISOString()
    const [subscription, catalog, openCheckout, latestPayment] = await Promise.all([
      this.subscription(workspaceId),
      this.catalog(atIso),
      this.openCheckout(workspaceId),
      this.latestPayment(workspaceId),
    ])

    return {
      workspaceId,
      subscription,
      catalog,
      openCheckout,
      latestPayment,
    }
  }

  private async catalog(atIso: string): Promise<BillingCenterReadModel['catalog']> {
    const rows = await this.db
      .select({
        code: plans.code,
        name: plans.name,
        amountMinor: planPrices.amountMinor,
        currency: planPrices.currency,
        billingPeriod: planPrices.billingPeriod,
      })
      .from(plans)
      .innerJoin(planPrices, eq(planPrices.planId, plans.id))
      .where(
        and(
          eq(plans.active, true),
          eq(planPrices.billingPeriod, 'MONTH'),
          lte(planPrices.activeFrom, atIso),
          or(isNull(planPrices.activeUntil), gt(planPrices.activeUntil, atIso)),
        ),
      )
      .orderBy(asc(plans.code), asc(planPrices.activeFrom))

    const catalogPlans: BillingCenterReadModel['catalog']['plans'] = []
    const seen = new Set<PlanCode>()
    for (const row of rows) {
      const code = planCode(row.code)
      if (seen.has(code))
        throw new BillingCenterReaderError(`Multiple active prices for billing plan ${code}`)
      seen.add(code)
      catalogPlans.push({
        code,
        name: row.name,
        price: price(row),
      })
    }

    const slotRows = await this.db
      .select({
        amountMinor: integrationSlotPrices.amountMinor,
        currency: integrationSlotPrices.currency,
        billingPeriod: integrationSlotPrices.billingPeriod,
      })
      .from(integrationSlotPrices)
      .where(
        and(
          eq(integrationSlotPrices.unitSlots, 1),
          eq(integrationSlotPrices.billingPeriod, 'MONTH'),
          lte(integrationSlotPrices.activeFrom, atIso),
          or(
            isNull(integrationSlotPrices.activeUntil),
            gt(integrationSlotPrices.activeUntil, atIso),
          ),
        ),
      )
      .limit(2)
    if (slotRows.length > 1)
      throw new BillingCenterReaderError('Multiple active integration slot prices')

    return {
      plans: catalogPlans,
      integrationSlotUnitPrice: slotRows[0] ? price(slotRows[0]) : null,
    }
  }

  private async subscription(
    workspaceId: string,
  ): Promise<BillingCenterReadModel['subscription']> {
    const [row] = await this.db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, workspaceId))
      .limit(1)
    if (!row) return null

    let subscriptionPlan: { code: PlanCode; name: string } | null = null
    if (row.planId) {
      const [plan] = await this.db.select().from(plans).where(eq(plans.id, row.planId)).limit(1)
      if (!plan) throw new BillingCenterReaderError('Subscription plan is missing')
      subscriptionPlan = { code: planCode(plan.code), name: plan.name }
    }

    const items = await this.db
      .select()
      .from(subscriptionItems)
      .where(eq(subscriptionItems.subscriptionId, row.id))

    const baseItem = items.find((item) => item.type === 'BASE_PLAN')
    if (row.planId === null && baseItem)
      throw new BillingCenterReaderError('Subscription base-plan item exists without a plan')
    if (row.planId !== null && !baseItem?.planPriceId)
      throw new BillingCenterReaderError('Subscription base-plan price is missing')

    let basePlanPrice: BillingCenterPriceRead | null = null
    if (baseItem?.planPriceId) {
      const [storedPrice] = await this.db
        .select()
        .from(planPrices)
        .where(eq(planPrices.id, baseItem.planPriceId))
        .limit(1)
      if (!storedPrice) throw new BillingCenterReaderError('Subscription base-plan price is missing')
      if (row.planId === null || storedPrice.planId !== row.planId)
        throw new BillingCenterReaderError('Subscription base-plan price does not match its plan')
      basePlanPrice = price(storedPrice)
    }

    const slotItem = items.find((item) => item.type === 'CRM_SLOT')
    if (slotItem && !slotItem.integrationSlotPriceId)
      throw new BillingCenterReaderError('Subscription integration-slot price is missing')
    let integrationSlots: NonNullable<BillingCenterReadModel['subscription']>['integrationSlots'] =
      null
    if (slotItem?.integrationSlotPriceId) {
      const [storedPrice] = await this.db
        .select()
        .from(integrationSlotPrices)
        .where(eq(integrationSlotPrices.id, slotItem.integrationSlotPriceId))
        .limit(1)
      if (!storedPrice) throw new BillingCenterReaderError('Subscription slot price is missing')
      integrationSlots = {
        quantity: slotItem.quantity,
        unitPrice: price(storedPrice),
      }
    }

    return {
      status: row.status,
      plan: subscriptionPlan,
      currentPeriodStart: isoOrNull(row.currentPeriodStart),
      currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
      canceledAt: isoOrNull(row.canceledAt),
      basePlanPrice,
      integrationSlots,
    }
  }

  private async openCheckout(
    workspaceId: string,
  ): Promise<BillingCenterReadModel['openCheckout']> {
    const [row] = await this.db
      .select()
      .from(checkoutAttempts)
      .where(
        and(
          eq(checkoutAttempts.workspaceId, workspaceId),
          or(
            eq(checkoutAttempts.status, 'CREATED'),
            eq(checkoutAttempts.status, 'PROVIDER_PENDING'),
          ),
        ),
      )
      .orderBy(desc(checkoutAttempts.createdAt))
      .limit(1)
    if (!row) return null

    const [storedPrice] = await this.db
      .select({ planId: planPrices.planId })
      .from(planPrices)
      .where(eq(planPrices.id, row.planPriceId))
      .limit(1)
    if (!storedPrice) throw new BillingCenterReaderError('Checkout plan price is missing')
    const [plan] = await this.db
      .select({ code: plans.code })
      .from(plans)
      .where(eq(plans.id, storedPrice.planId))
      .limit(1)
    if (!plan) throw new BillingCenterReaderError('Checkout plan is missing')

    return {
      checkoutId: row.id,
      status: row.status as Extract<CheckoutAttemptStatus, 'CREATED' | 'PROVIDER_PENDING'>,
      planCode: planCode(plan.code),
      integrationSlotQuantity: row.integrationSlotQuantity,
      amountMinor: row.amountMinor,
      currency: 'RUB',
      confirmationUrl: row.providerConfirmationUrl,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    }
  }

  private async latestPayment(
    workspaceId: string,
  ): Promise<BillingCenterReadModel['latestPayment']> {
    const [row] = await this.db
      .select()
      .from(payments)
      .where(eq(payments.workspaceId, workspaceId))
      .orderBy(desc(payments.createdAt), desc(payments.updatedAt))
      .limit(1)
    if (!row) return null

    return {
      status: row.status,
      amountMinor: row.amountMinor,
      currency: 'RUB',
      refundedAmountMinor: row.refundedAmountMinor,
      paidAt: isoOrNull(row.paidAt),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    }
  }
}
