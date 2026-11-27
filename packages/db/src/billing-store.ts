import { createHash, randomUUID } from 'node:crypto'
import {
  addonsWithinPlan,
  assertSubscriptionTransition,
  isAddonQuantity,
  isBillingCurrency,
  isBillingPeriod,
  MAX_ADDON_QUANTITY,
  OPERATOR_UNLIMITED,
  PLAN_CODES,
  planConnectionLimit,
  defaultAiPackUnit,
  planSeatAllowance,
  proratedAddonMinor,
  type BillingCurrency,
  type BillingPeriod,
  type CheckoutAttempt,
  type Payment,
  type PaymentWebhookEvent,
  type PlanCode,
  type Subscription,
} from '@aera/domain'
import { and, eq, gt, isNull, lt, lte, or, sql } from 'drizzle-orm'
import {
  aiRequestPackPrices,
  checkoutAttempts,
  integrationSlotPrices,
  paymentAttempts,
  paymentWebhookEvents,
  payments,
  planPrices,
  plans,
  subscriptionItems,
  subscriptions,
} from './billing-schema'
import { workspaces } from './schema'
import type { AeraDatabase } from './store'

export const PERSISTED_PAYMENT_PROVIDERS = [
  'YOOKASSA',
  'TBANK',
  'CLOUDPAYMENTS',
  'PRODAMUS',
] as const
export type PersistedPaymentProvider = (typeof PERSISTED_PAYMENT_PROVIDERS)[number]

export function isPersistedPaymentProvider(value: unknown): value is PersistedPaymentProvider {
  return PERSISTED_PAYMENT_PROVIDERS.includes(value as PersistedPaymentProvider)
}

export type BillingStoreErrorCode =
  | 'PLAN_PRICE_UNAVAILABLE'
  | 'SLOT_PRICE_UNAVAILABLE'
  | 'AI_PACK_PRICE_UNAVAILABLE'
  | 'CHECKOUT_IDEMPOTENCY_CONFLICT'
  | 'CHECKOUT_ALREADY_OPEN'
  | 'CHECKOUT_NOT_FOUND'
  | 'SUBSCRIPTION_ALREADY_PAID'
  | 'PROVIDER_PAYMENT_CONFLICT'
  | 'WEBHOOK_EVENT_CONFLICT'
  | 'PAYMENT_NOT_FOUND'
  | 'PROVIDER_AMOUNT_MISMATCH'
  | 'SUBSCRIPTION_NOT_ACTIVE'
  | 'ADDON_PRICE_CHANGED'
  | 'CHECKOUT_FAILED'

export class BillingStoreError extends Error {
  constructor(readonly code: BillingStoreErrorCode) {
    super(code)
    this.name = 'BillingStoreError'
  }
}

export type BillingCheckoutSelection = {
  workspaceId: string
  planCode: PlanCode
  integrationSlotQuantity: number
  /** Extra historical +500 AI request packs; omitted means none. New Revenue Control checkout does not sell them. */
  aiRequestPackQuantity?: number
  /** Credits in each pack (AERA 2.0: 500, 2 000 or 5 000); the list's smallest when omitted. */
  aiPackUnit?: number
  /** MONTH when omitted; YEAR buys 12 months at once at the yearly price. */
  billingPeriod?: BillingPeriod
  /** Explicit for new checkout paths. Omitted only for backward-compatible historical YooKassa callers. */
  provider?: PersistedPaymentProvider
  /** Explicit for new checkout paths. Omitted only for backward-compatible historical RUB callers. */
  currency?: BillingCurrency
  idempotencyKey: string
  at: Date
}

export type BillingCheckoutContext = {
  checkout: CheckoutAttempt
  subscription: Subscription
  billingPeriod: BillingPeriod
  planCode: PlanCode
  /** Credits in each AI pack of this checkout, when it has packs and the size is known. */
  aiPackUnit?: number
}

export type BillingAddonSelection = {
  workspaceId: string
  /** Extra CRMs to add on top of what the paid period already has. */
  integrationSlotQuantity: number
  /** Extra AI request packs to add on top of what the paid period already has. */
  aiRequestPackQuantity: number
  /** Credits in each pack; the size the subscription already has, else the list's smallest. */
  aiPackUnit?: number
  provider: PersistedPaymentProvider
  currency: BillingCurrency
  idempotencyKey: string
  at: Date
}

export type ProviderPaymentSnapshot = {
  /** Historical callers may omit provider; omission means the legacy YooKassa path only. */
  provider?: PersistedPaymentProvider
  providerPaymentId: string
  providerState: 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled'
  amountMinor: number
  currency: BillingCurrency
  paid: boolean
  paidAt: string | null
  metadata: Readonly<Record<string, unknown>>
}

/** How long a checkout may sit before the provider payment starts; a start takes seconds. */
const STALE_CREATED_CHECKOUT_MS = 10 * 60 * 1000

/** T-Bank accepts an OrderId of at most 36 characters, so the id is `chk_` plus 32 hex digits. */
const checkoutId = () => `chk_${randomUUID().replaceAll('-', '')}`

/** An unpaid checkout for the same purchase whose payment page can simply be opened again. */
const resumable = (open: typeof checkoutAttempts.$inferSelect, fingerprint: string) =>
  open.status === 'PROVIDER_PENDING' &&
  open.providerConfirmationUrl !== null &&
  open.requestFingerprint === fingerprint

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function checkoutDto(row: typeof checkoutAttempts.$inferSelect): CheckoutAttempt {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subscriptionId: row.subscriptionId,
    provider: row.provider,
    idempotencyKey: row.idempotencyKey,
    requestFingerprint: row.requestFingerprint,
    status: row.status,
    planPriceId: row.planPriceId,
    integrationSlotPriceId: row.integrationSlotPriceId,
    integrationSlotQuantity: row.integrationSlotQuantity,
    aiRequestPackPriceId: row.aiRequestPackPriceId,
    aiRequestPackQuantity: row.aiRequestPackQuantity,
    amountMinor: row.amountMinor,
    currency: row.currency,
    providerCheckoutId: row.providerCheckoutId,
    providerConfirmationUrl: row.providerConfirmationUrl,
    kind: row.kind,
    addonPeriodEnd: row.addonPeriodEnd ? iso(row.addonPeriodEnd) : null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function subscriptionDto(row: typeof subscriptions.$inferSelect): Subscription {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    planId: row.planId,
    status: row.status,
    currentPeriodStart: isoOrNull(row.currentPeriodStart),
    currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
    trialStart: isoOrNull(row.trialStart),
    trialEnd: isoOrNull(row.trialEnd),
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    canceledAt: isoOrNull(row.canceledAt),
    provider: row.provider,
    providerCustomerId: row.providerCustomerId,
    providerSubscriptionId: row.providerSubscriptionId,
    providerStateUpdatedAt: isoOrNull(row.providerStateUpdatedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function paymentDto(row: typeof payments.$inferSelect): Payment {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subscriptionId: row.subscriptionId,
    checkoutAttemptId: row.checkoutAttemptId,
    provider: row.provider,
    providerPaymentId: row.providerPaymentId,
    status: row.status,
    amountMinor: row.amountMinor,
    currency: row.currency,
    refundedAmountMinor: row.refundedAmountMinor,
    paidAt: isoOrNull(row.paidAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function webhookDto(row: typeof paymentWebhookEvents.$inferSelect): PaymentWebhookEvent {
  return {
    id: row.id,
    provider: row.provider,
    providerEventId: row.providerEventId,
    payloadHash: row.payloadHash,
    payload: row.payload,
    status: row.status,
    eventType: row.eventType,
    occurredAt: iso(row.occurredAt),
    processedAt: isoOrNull(row.processedAt),
    failureCode: row.failureCode,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function checkoutFingerprint(
  planCode: PlanCode,
  integrationSlotQuantity: number,
  aiRequestPackQuantity: number,
  billingPeriod: BillingPeriod,
  provider: PersistedPaymentProvider,
  currency: BillingCurrency,
): string {
  // Preserve the original historical YooKassa/RUB fingerprint so prior idempotency keys replay.
  const monthly =
    aiRequestPackQuantity === 0
      ? `${planCode}:${integrationSlotQuantity}`
      : `${planCode}:${integrationSlotQuantity}:ai${aiRequestPackQuantity}`
  const periodSelection = billingPeriod === 'MONTH' ? monthly : `${monthly}:${billingPeriod}`
  const selection =
    provider === 'YOOKASSA' && currency === 'RUB'
      ? periodSelection
      : `${periodSelection}:${provider}:${currency}`
  return createHash('sha256').update(selection).digest('hex')
}

function periodEnd(value: Date, period: BillingPeriod): string {
  const result = new Date(value)
  const day = result.getUTCDate()
  result.setUTCDate(1)
  result.setUTCMonth(result.getUTCMonth() + (period === 'YEAR' ? 12 : 1))
  const lastDay = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate()
  result.setUTCDate(Math.min(day, lastDay))
  return result.toISOString()
}

export class DrizzleBillingStore {
  constructor(private readonly db: AeraDatabase) {}

  async createOrReuseCheckout(input: BillingCheckoutSelection): Promise<BillingCheckoutContext> {
    const aiRequestPackQuantity = input.aiRequestPackQuantity ?? 0
    const period = input.billingPeriod ?? 'MONTH'
    const provider = input.provider ?? 'YOOKASSA'
    const currency = input.currency ?? 'RUB'
    if (!isBillingPeriod(period)) throw new Error('billingPeriod must be MONTH or YEAR')
    if (!isPersistedPaymentProvider(provider)) throw new Error('Unsupported payment provider')
    if (!isBillingCurrency(currency)) throw new Error('currency must be RUB or USD')
    if (!isAddonQuantity(input.integrationSlotQuantity))
      throw new Error(
        `integrationSlotQuantity must be an integer between 0 and ${MAX_ADDON_QUANTITY}`,
      )
    if (!isAddonQuantity(aiRequestPackQuantity))
      throw new Error(
        `aiRequestPackQuantity must be an integer between 0 and ${MAX_ADDON_QUANTITY}`,
      )
    if (
      !addonsWithinPlan(input.planCode, {
        crm: input.integrationSlotQuantity,
        aiRequestPacks: aiRequestPackQuantity,
      })
    )
      throw new Error(`Add-ons exceed what plan ${input.planCode} allows`)
    if (!input.idempotencyKey || input.idempotencyKey.length > 128)
      throw new Error('idempotencyKey must be 1-128 characters')

    const fingerprint =
      checkoutFingerprint(
        input.planCode,
        input.integrationSlotQuantity,
        aiRequestPackQuantity,
        period,
        provider,
        currency,
      ) + (input.aiPackUnit === undefined ? '' : `:unit${input.aiPackUnit}`)
    await this.releaseStaleCheckouts(input.workspaceId, input.at)
    const [existing] = await this.db
      .select()
      .from(checkoutAttempts)
      .where(
        and(
          eq(checkoutAttempts.workspaceId, input.workspaceId),
          eq(checkoutAttempts.idempotencyKey, input.idempotencyKey),
        ),
      )
      .limit(1)
    if (existing) return this.existingCheckoutContext(existing, input, fingerprint)

    const at = input.at.toISOString()
    const [plan] = await this.db
      .select()
      .from(plans)
      .where(and(eq(plans.code, input.planCode), eq(plans.active, true)))
      .limit(1)
    if (!plan) throw new BillingStoreError('PLAN_PRICE_UNAVAILABLE')

    const planPriceRows = await this.db
      .select()
      .from(planPrices)
      .where(
        and(
          eq(planPrices.planId, plan.id),
          eq(planPrices.currency, currency),
          eq(planPrices.billingPeriod, period),
          lte(planPrices.activeFrom, at),
          or(isNull(planPrices.activeUntil), gt(planPrices.activeUntil, at)),
        ),
      )
      .limit(2)
    if (planPriceRows.length !== 1) throw new BillingStoreError('PLAN_PRICE_UNAVAILABLE')
    const planPrice = planPriceRows[0]!

    let slotPrice: typeof integrationSlotPrices.$inferSelect | undefined
    if (input.integrationSlotQuantity > 0) {
      const slotPriceRows = await this.db
        .select()
        .from(integrationSlotPrices)
        .where(
          and(
            eq(integrationSlotPrices.unitSlots, 1),
            eq(integrationSlotPrices.currency, currency),
            eq(integrationSlotPrices.billingPeriod, period),
            lte(integrationSlotPrices.activeFrom, at),
            or(
              isNull(integrationSlotPrices.activeUntil),
              gt(integrationSlotPrices.activeUntil, at),
            ),
          ),
        )
        .limit(2)
      if (slotPriceRows.length !== 1) throw new BillingStoreError('SLOT_PRICE_UNAVAILABLE')
      slotPrice = slotPriceRows[0]!
    }

    let aiPackPrice: typeof aiRequestPackPrices.$inferSelect | undefined
    if (aiRequestPackQuantity > 0) {
      const aiPackPriceRows = await this.db
        .select()
        .from(aiRequestPackPrices)
        .where(
          and(
            eq(
              aiRequestPackPrices.unitRequests,
              input.aiPackUnit ?? defaultAiPackUnit(planPrice.catalogVersion),
            ),
            eq(aiRequestPackPrices.catalogVersion, planPrice.catalogVersion),
            eq(aiRequestPackPrices.currency, currency),
            eq(aiRequestPackPrices.billingPeriod, period),
            lte(aiRequestPackPrices.activeFrom, at),
            or(isNull(aiRequestPackPrices.activeUntil), gt(aiRequestPackPrices.activeUntil, at)),
          ),
        )
        .limit(2)
      if (aiPackPriceRows.length !== 1) throw new BillingStoreError('AI_PACK_PRICE_UNAVAILABLE')
      aiPackPrice = aiPackPriceRows[0]!
    }
    // The exact cap of the plan's own list and pack size: plans never overlap.
    if (
      !addonsWithinPlan(
        input.planCode,
        { crm: input.integrationSlotQuantity, aiRequestPacks: aiRequestPackQuantity },
        {
          catalog: planPrice.catalogVersion,
          ...(aiPackPrice ? { packUnit: aiPackPrice.unitRequests } : {}),
        },
      )
    )
      throw new Error(`Add-ons exceed what plan ${input.planCode} allows`)

    const subscription = await this.ensureSubscription(input.workspaceId, input.at)
    if (['ACTIVE', 'PAST_DUE', 'GRACE_PERIOD'].includes(subscription.status))
      throw new BillingStoreError('SUBSCRIPTION_ALREADY_PAID')

    const amountMinor =
      planPrice.amountMinor +
      (slotPrice?.amountMinor ?? 0) * input.integrationSlotQuantity +
      (aiPackPrice?.amountMinor ?? 0) * aiRequestPackQuantity
    const id = checkoutId()
    try {
      const [created] = await this.db
        .insert(checkoutAttempts)
        .values({
          id,
          workspaceId: input.workspaceId,
          subscriptionId: subscription.id,
          provider,
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: fingerprint,
          status: 'CREATED',
          planPriceId: planPrice.id,
          integrationSlotPriceId: slotPrice?.id ?? null,
          integrationSlotQuantity: input.integrationSlotQuantity,
          aiRequestPackPriceId: aiPackPrice?.id ?? null,
          aiRequestPackQuantity,
          amountMinor,
          currency,
          createdAt: at,
          updatedAt: at,
        })
        .returning()
      return {
        checkout: checkoutDto(created!),
        subscription,
        planCode: input.planCode,
        billingPeriod: planPrice.billingPeriod,
        ...(aiPackPrice ? { aiPackUnit: aiPackPrice.unitRequests } : {}),
      }
    } catch (error) {
      const [raced] = await this.db
        .select()
        .from(checkoutAttempts)
        .where(
          and(
            eq(checkoutAttempts.workspaceId, input.workspaceId),
            eq(checkoutAttempts.idempotencyKey, input.idempotencyKey),
          ),
        )
        .limit(1)
      if (raced) return this.existingCheckoutContext(raced, input, fingerprint)

      const open = await this.openCheckoutRow(input.workspaceId)
      // Coming back to the same purchase reopens the payment page that is already waiting.
      if (open && resumable(open, fingerprint))
        return this.existingCheckoutContext(open, input, fingerprint)
      if (open) throw new BillingStoreError('CHECKOUT_ALREADY_OPEN')
      throw error
    }
  }

  /**
   * Adds extra CRMs or AI packs to an ACTIVE paid period. The customer pays only for the part of
   * the period that is left, at the add-on prices of the plan's billing period, and the period end
   * does not move. Plan limits still apply to the new totals, so a plan never outgrows the next one.
   */
  async createOrReuseAddonCheckout(input: BillingAddonSelection): Promise<BillingCheckoutContext> {
    if (!isPersistedPaymentProvider(input.provider)) throw new Error('Unsupported payment provider')
    if (!isBillingCurrency(input.currency)) throw new Error('currency must be RUB or USD')
    if (
      !isAddonQuantity(input.integrationSlotQuantity) ||
      !isAddonQuantity(input.aiRequestPackQuantity) ||
      input.integrationSlotQuantity + input.aiRequestPackQuantity === 0
    )
      throw new Error('An add-on purchase needs at least one extra CRM or AI pack')
    if (!input.idempotencyKey || input.idempotencyKey.length > 128)
      throw new Error('idempotencyKey must be 1-128 characters')

    const subscription = await this.ensureSubscription(input.workspaceId, input.at)
    if (
      subscription.status !== 'ACTIVE' ||
      !subscription.currentPeriodStart ||
      !subscription.currentPeriodEnd ||
      new Date(subscription.currentPeriodEnd).getTime() <= input.at.getTime()
    )
      throw new BillingStoreError('SUBSCRIPTION_NOT_ACTIVE')

    const items = await this.db
      .select()
      .from(subscriptionItems)
      .where(eq(subscriptionItems.subscriptionId, subscription.id))
    const base = items.find((item) => item.type === 'BASE_PLAN')
    const crmItem = items.find((item) => item.type === 'CRM_SLOT')
    const aiItem = items.find((item) => item.type === 'AI_REQUEST_PACK')
    if (!base?.planPriceId) throw new BillingStoreError('SUBSCRIPTION_NOT_ACTIVE')
    const [planRow] = await this.db
      .select({ price: planPrices, code: plans.code })
      .from(planPrices)
      .innerJoin(plans, eq(plans.id, planPrices.planId))
      .where(eq(planPrices.id, base.planPriceId))
      .limit(1)
    if (!planRow || !PLAN_CODES.includes(planRow.code as PlanCode))
      throw new BillingStoreError('PLAN_PRICE_UNAVAILABLE')
    const planCode = planRow.code as PlanCode
    const period = planRow.price.billingPeriod
    if (planRow.price.currency !== input.currency)
      throw new BillingStoreError('PLAN_PRICE_UNAVAILABLE')
    if (
      !addonsWithinPlan(planCode, {
        crm: (crmItem?.quantity ?? 0) + input.integrationSlotQuantity,
        aiRequestPacks: (aiItem?.quantity ?? 0) + input.aiRequestPackQuantity,
      })
    )
      throw new Error(`Add-ons exceed what plan ${planCode} allows`)

    const fingerprint = `ADDON:${planCode}:${input.integrationSlotQuantity}:ai${input.aiRequestPackQuantity}:${period}:${input.provider}:${input.currency}:${subscription.currentPeriodEnd}${input.aiPackUnit === undefined ? '' : `:unit${input.aiPackUnit}`}`
    await this.releaseStaleCheckouts(input.workspaceId, input.at)
    const [existing] = await this.db
      .select()
      .from(checkoutAttempts)
      .where(
        and(
          eq(checkoutAttempts.workspaceId, input.workspaceId),
          eq(checkoutAttempts.idempotencyKey, input.idempotencyKey),
        ),
      )
      .limit(1)
    if (existing) {
      if (existing.requestFingerprint !== fingerprint)
        throw new BillingStoreError('CHECKOUT_IDEMPOTENCY_CONFLICT')
      return { checkout: checkoutDto(existing), subscription, planCode, billingPeriod: period }
    }

    const at = input.at.toISOString()
    let slotPrice: typeof integrationSlotPrices.$inferSelect | undefined
    if (input.integrationSlotQuantity > 0) {
      const rows = await this.db
        .select()
        .from(integrationSlotPrices)
        .where(
          and(
            eq(integrationSlotPrices.unitSlots, 1),
            eq(integrationSlotPrices.currency, input.currency),
            eq(integrationSlotPrices.billingPeriod, period),
            lte(integrationSlotPrices.activeFrom, at),
            or(
              isNull(integrationSlotPrices.activeUntil),
              gt(integrationSlotPrices.activeUntil, at),
            ),
          ),
        )
        .limit(2)
      if (rows.length !== 1) throw new BillingStoreError('SLOT_PRICE_UNAVAILABLE')
      slotPrice = rows[0]!
    }
    let aiPackPrice: typeof aiRequestPackPrices.$inferSelect | undefined
    if (input.aiRequestPackQuantity > 0) {
      let unit = input.aiPackUnit
      if (unit === undefined && aiItem?.aiRequestPackPriceId) {
        const [held] = await this.db
          .select({ unitRequests: aiRequestPackPrices.unitRequests })
          .from(aiRequestPackPrices)
          .where(eq(aiRequestPackPrices.id, aiItem.aiRequestPackPriceId))
          .limit(1)
        unit = held?.unitRequests
      }
      const rows = await this.db
        .select()
        .from(aiRequestPackPrices)
        .where(
          and(
            eq(
              aiRequestPackPrices.unitRequests,
              unit ?? defaultAiPackUnit(planRow.price.catalogVersion),
            ),
            eq(aiRequestPackPrices.catalogVersion, planRow.price.catalogVersion),
            eq(aiRequestPackPrices.currency, input.currency),
            eq(aiRequestPackPrices.billingPeriod, period),
            lte(aiRequestPackPrices.activeFrom, at),
            or(isNull(aiRequestPackPrices.activeUntil), gt(aiRequestPackPrices.activeUntil, at)),
          ),
        )
        .limit(2)
      if (rows.length !== 1) throw new BillingStoreError('AI_PACK_PRICE_UNAVAILABLE')
      aiPackPrice = rows[0]!
      // Packs of different sizes cannot share one subscription item.
      if (aiItem?.aiRequestPackPriceId) {
        const [current] = await this.db
          .select({ unitRequests: aiRequestPackPrices.unitRequests })
          .from(aiRequestPackPrices)
          .where(eq(aiRequestPackPrices.id, aiItem.aiRequestPackPriceId))
          .limit(1)
        if (current && current.unitRequests !== aiPackPrice.unitRequests)
          throw new BillingStoreError('ADDON_PRICE_CHANGED')
      }
    }
    {
      // The exact cap of the plan's own list and the held pack size: plans never overlap.
      let packUnit = aiPackPrice?.unitRequests
      if (packUnit === undefined && aiItem?.aiRequestPackPriceId) {
        const [held] = await this.db
          .select({ unitRequests: aiRequestPackPrices.unitRequests })
          .from(aiRequestPackPrices)
          .where(eq(aiRequestPackPrices.id, aiItem.aiRequestPackPriceId))
          .limit(1)
        packUnit = held?.unitRequests
      }
      if (
        !addonsWithinPlan(
          planCode,
          {
            crm: (crmItem?.quantity ?? 0) + input.integrationSlotQuantity,
            aiRequestPacks: (aiItem?.quantity ?? 0) + input.aiRequestPackQuantity,
          },
          { catalog: planRow.price.catalogVersion, ...(packUnit ? { packUnit } : {}) },
        )
      )
        throw new Error(`Add-ons exceed what plan ${planCode} allows`)
    }

    const amountMinor = proratedAddonMinor({
      fullPeriodMinor:
        (slotPrice?.amountMinor ?? 0) * input.integrationSlotQuantity +
        (aiPackPrice?.amountMinor ?? 0) * input.aiRequestPackQuantity,
      periodStart: new Date(subscription.currentPeriodStart),
      periodEnd: new Date(subscription.currentPeriodEnd),
      at: input.at,
    })
    if (amountMinor <= 0) throw new BillingStoreError('SUBSCRIPTION_NOT_ACTIVE')

    try {
      const [created] = await this.db
        .insert(checkoutAttempts)
        .values({
          id: checkoutId(),
          workspaceId: input.workspaceId,
          subscriptionId: subscription.id,
          provider: input.provider,
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: fingerprint,
          status: 'CREATED',
          planPriceId: base.planPriceId,
          integrationSlotPriceId: slotPrice?.id ?? null,
          integrationSlotQuantity: input.integrationSlotQuantity,
          aiRequestPackPriceId: aiPackPrice?.id ?? null,
          aiRequestPackQuantity: input.aiRequestPackQuantity,
          amountMinor,
          currency: input.currency,
          kind: 'ADDON',
          addonPeriodEnd: subscription.currentPeriodEnd,
          createdAt: at,
          updatedAt: at,
        })
        .returning()
      return {
        checkout: checkoutDto(created!),
        subscription,
        planCode,
        billingPeriod: period,
        ...(aiPackPrice ? { aiPackUnit: aiPackPrice.unitRequests } : {}),
      }
    } catch (error) {
      const open = await this.openCheckoutRow(input.workspaceId)
      if (open && resumable(open, fingerprint))
        return { checkout: checkoutDto(open), subscription, planCode, billingPeriod: period }
      if (open) throw new BillingStoreError('CHECKOUT_ALREADY_OPEN')
      throw error
    }
  }

  /** The one checkout that still blocks a new one in this workspace, if any. */
  async findOpenCheckout(workspaceId: string): Promise<CheckoutAttempt | undefined> {
    const open = await this.openCheckoutRow(workspaceId)
    return open ? checkoutDto(open) : undefined
  }

  /**
   * Closes a checkout whose payment the provider has already canceled, because the customer left
   * it unpaid and chose something else. The subscription does not change: nothing was charged.
   */
  async releaseAbandonedCheckout(input: { checkoutId: string; at: Date }): Promise<void> {
    const at = input.at.toISOString()
    await this.db.transaction(async (tx) => {
      const [released] = await tx
        .update(checkoutAttempts)
        .set({ status: 'CANCELED', updatedAt: at })
        .where(
          and(
            eq(checkoutAttempts.id, input.checkoutId),
            eq(checkoutAttempts.status, 'PROVIDER_PENDING'),
          ),
        )
        .returning({ id: checkoutAttempts.id })
      if (!released) return
      await tx
        .update(payments)
        .set({ status: 'FAILED', updatedAt: at })
        .where(and(eq(payments.checkoutAttemptId, released.id), eq(payments.status, 'PENDING')))
    })
  }

  private async openCheckoutRow(workspaceId: string) {
    const [open] = await this.db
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
      .limit(1)
    return open
  }

  /**
   * Closes a checkout whose provider payment could not be started, so it no longer blocks the
   * workspace from paying. Only a checkout that never reached the provider can fail this way.
   */
  async failCheckout(input: { checkoutId: string; at: Date }): Promise<void> {
    await this.db
      .update(checkoutAttempts)
      .set({ status: 'FAILED', updatedAt: input.at.toISOString() })
      .where(
        and(
          eq(checkoutAttempts.id, input.checkoutId),
          eq(checkoutAttempts.status, 'CREATED'),
          isNull(checkoutAttempts.providerCheckoutId),
        ),
      )
  }

  /** A checkout that never reached the provider after this long was abandoned by a failed start. */
  private async releaseStaleCheckouts(workspaceId: string, at: Date): Promise<void> {
    const cutoff = new Date(at.getTime() - STALE_CREATED_CHECKOUT_MS).toISOString()
    await this.db
      .update(checkoutAttempts)
      .set({ status: 'FAILED', updatedAt: at.toISOString() })
      .where(
        and(
          eq(checkoutAttempts.workspaceId, workspaceId),
          eq(checkoutAttempts.status, 'CREATED'),
          isNull(checkoutAttempts.providerCheckoutId),
          lt(checkoutAttempts.createdAt, cutoff),
        ),
      )
  }

  async attachProviderPayment(input: {
    checkoutId: string
    providerPaymentId: string
    confirmationUrl: string | null
    at: Date
  }): Promise<Payment> {
    const [checkout] = await this.db
      .select()
      .from(checkoutAttempts)
      .where(eq(checkoutAttempts.id, input.checkoutId))
      .limit(1)
    if (!checkout || !checkout.subscriptionId) throw new BillingStoreError('CHECKOUT_NOT_FOUND')

    const at = input.at.toISOString()
    const [existing] = await this.db
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.provider, checkout.provider),
          eq(payments.providerPaymentId, input.providerPaymentId),
        ),
      )
      .limit(1)
    if (existing) return this.assertAttachedPayment(existing, checkout)

    if (checkout.status === 'PROVIDER_PENDING') {
      if (checkout.providerCheckoutId !== input.providerPaymentId)
        throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')
      const [attached] = await this.db
        .select()
        .from(payments)
        .where(eq(payments.checkoutAttemptId, checkout.id))
        .limit(1)
      if (!attached) throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')
      return this.assertAttachedPayment(attached, checkout)
    }
    if (checkout.status !== 'CREATED' || checkout.providerCheckoutId !== null)
      throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')

    try {
      return await this.db.transaction(async (tx) => {
        const claimed = await tx
          .update(checkoutAttempts)
          .set({
            status: 'PROVIDER_PENDING',
            providerCheckoutId: input.providerPaymentId,
            providerConfirmationUrl: input.confirmationUrl,
            updatedAt: at,
          })
          .where(
            and(
              eq(checkoutAttempts.id, checkout.id),
              eq(checkoutAttempts.status, 'CREATED'),
              isNull(checkoutAttempts.providerCheckoutId),
            ),
          )
          .returning({ id: checkoutAttempts.id })
        if (!claimed[0]) throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')

        const [created] = await tx
          .insert(payments)
          .values({
            id: `pay_${randomUUID()}`,
            workspaceId: checkout.workspaceId,
            subscriptionId: checkout.subscriptionId!,
            checkoutAttemptId: checkout.id,
            provider: checkout.provider,
            providerPaymentId: input.providerPaymentId,
            status: 'PENDING',
            amountMinor: checkout.amountMinor,
            currency: checkout.currency,
            refundedAmountMinor: 0,
            createdAt: at,
            updatedAt: at,
          })
          .returning()
        return paymentDto(created!)
      })
    } catch (error) {
      const [raced] = await this.db
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.provider, checkout.provider),
            eq(payments.providerPaymentId, input.providerPaymentId),
          ),
        )
        .limit(1)
      if (raced) {
        const [latestCheckout] = await this.db
          .select()
          .from(checkoutAttempts)
          .where(eq(checkoutAttempts.id, checkout.id))
          .limit(1)
        if (!latestCheckout) throw new BillingStoreError('CHECKOUT_NOT_FOUND')
        return this.assertAttachedPayment(raced, latestCheckout)
      }
      throw error
    }
  }

  async findPaymentByProviderId(
    provider: PersistedPaymentProvider,
    providerPaymentId: string,
  ): Promise<Payment | undefined> {
    const [row] = await this.db
      .select()
      .from(payments)
      .where(
        and(eq(payments.provider, provider), eq(payments.providerPaymentId, providerPaymentId)),
      )
      .limit(1)
    return row ? paymentDto(row) : undefined
  }

  async journalWebhook(input: {
    /** Historical callers may omit provider; omission means the legacy YooKassa path only. */
    provider?: PersistedPaymentProvider
    providerEventId: string
    payloadHash: string
    payload: Readonly<Record<string, unknown>>
    eventType: string
    occurredAt: Date
  }): Promise<{ event: PaymentWebhookEvent; created: boolean }> {
    const provider = input.provider ?? 'YOOKASSA'
    const id = `wev_${randomUUID()}`
    const at = input.occurredAt.toISOString()
    const rows = await this.db
      .insert(paymentWebhookEvents)
      .values({
        id,
        provider,
        providerEventId: input.providerEventId,
        payloadHash: input.payloadHash,
        payload: { ...input.payload },
        status: 'RECEIVED',
        eventType: input.eventType,
        occurredAt: at,
        createdAt: at,
        updatedAt: at,
      })
      .onConflictDoNothing({
        target: [paymentWebhookEvents.provider, paymentWebhookEvents.providerEventId],
      })
      .returning()
    if (rows[0]) return { event: webhookDto(rows[0]), created: true }

    const [existing] = await this.db
      .select()
      .from(paymentWebhookEvents)
      .where(
        and(
          eq(paymentWebhookEvents.provider, provider),
          eq(paymentWebhookEvents.providerEventId, input.providerEventId),
        ),
      )
      .limit(1)
    if (!existing) throw new BillingStoreError('WEBHOOK_EVENT_CONFLICT')
    return { event: webhookDto(existing), created: false }
  }

  async markWebhookProcessed(eventId: string, at: Date): Promise<void> {
    await this.db
      .update(paymentWebhookEvents)
      .set({
        status: 'PROCESSED',
        processedAt: at.toISOString(),
        failureCode: null,
        updatedAt: at.toISOString(),
      })
      .where(
        and(
          eq(paymentWebhookEvents.id, eventId),
          or(
            eq(paymentWebhookEvents.status, 'RECEIVED'),
            eq(paymentWebhookEvents.status, 'FAILED'),
          ),
        ),
      )
  }

  async markWebhookFailed(eventId: string, failureCode: string, at: Date): Promise<void> {
    await this.db
      .update(paymentWebhookEvents)
      .set({
        status: 'FAILED',
        failureCode: failureCode.slice(0, 120),
        updatedAt: at.toISOString(),
      })
      .where(
        and(
          eq(paymentWebhookEvents.id, eventId),
          or(
            eq(paymentWebhookEvents.status, 'RECEIVED'),
            eq(paymentWebhookEvents.status, 'FAILED'),
          ),
        ),
      )
  }

  async applyVerifiedProviderPayment(
    snapshot: ProviderPaymentSnapshot,
    at: Date,
  ): Promise<Payment> {
    const provider = snapshot.provider ?? 'YOOKASSA'
    return this.db.transaction(async (tx) => {
      const [payment] = await tx
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.provider, provider),
            eq(payments.providerPaymentId, snapshot.providerPaymentId),
          ),
        )
        .limit(1)
      if (!payment) throw new BillingStoreError('PAYMENT_NOT_FOUND')
      if (payment.amountMinor !== snapshot.amountMinor || payment.currency !== snapshot.currency)
        throw new BillingStoreError('PROVIDER_AMOUNT_MISMATCH')
      if (
        payment.checkoutAttemptId === null ||
        snapshot.metadata['checkout_attempt_id'] !== payment.checkoutAttemptId ||
        snapshot.metadata['workspace_id'] !== payment.workspaceId
      )
        throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')

      const [checkout] = await tx
        .select()
        .from(checkoutAttempts)
        .where(eq(checkoutAttempts.id, payment.checkoutAttemptId))
        .limit(1)
      if (
        !checkout ||
        checkout.workspaceId !== payment.workspaceId ||
        checkout.subscriptionId !== payment.subscriptionId ||
        checkout.provider !== provider ||
        checkout.currency !== snapshot.currency ||
        checkout.providerCheckoutId !== snapshot.providerPaymentId
      )
        throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')

      if (payment.status === 'SUCCEEDED') {
        if (
          snapshot.providerState !== 'succeeded' ||
          !snapshot.paid ||
          !snapshot.paidAt ||
          checkout.status !== 'SUCCEEDED'
        )
          throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')
        return paymentDto(payment)
      }
      if (payment.status === 'FAILED') {
        if (snapshot.providerState !== 'canceled' || checkout.status !== 'CANCELED')
          throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')
        return paymentDto(payment)
      }
      if (payment.status === 'PARTIALLY_REFUNDED' || payment.status === 'REFUNDED')
        throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')
      if (checkout.status !== 'PROVIDER_PENDING')
        throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')

      const attemptStatus =
        snapshot.providerState === 'succeeded'
          ? 'SUCCEEDED'
          : snapshot.providerState === 'canceled'
            ? 'FAILED'
            : 'PENDING'
      await tx
        .insert(paymentAttempts)
        .values({
          id: `pat_${randomUUID()}`,
          paymentId: payment.id,
          providerAttemptId: `${provider}:${snapshot.providerPaymentId}:${snapshot.providerState}`,
          status: attemptStatus,
          providerState: snapshot.providerState,
          occurredAt: at.toISOString(),
          createdAt: at.toISOString(),
        })
        .onConflictDoNothing({ target: paymentAttempts.providerAttemptId })

      if (snapshot.providerState === 'succeeded') {
        if (!snapshot.paid || !snapshot.paidAt)
          throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')
        const paidAt = new Date(snapshot.paidAt)
        if (Number.isNaN(paidAt.getTime())) throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')
        if (
          (checkout.integrationSlotQuantity === 0 && checkout.integrationSlotPriceId !== null) ||
          (checkout.integrationSlotQuantity > 0 && checkout.integrationSlotPriceId === null) ||
          (checkout.aiRequestPackQuantity === 0 && checkout.aiRequestPackPriceId !== null) ||
          (checkout.aiRequestPackQuantity > 0 && checkout.aiRequestPackPriceId === null)
        )
          throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')

        if (checkout.kind === 'ADDON') {
          await this.applyAddonPayment(tx, { payment, checkout, paidAt, at })
          const [updated] = await tx
            .select()
            .from(payments)
            .where(eq(payments.id, payment.id))
            .limit(1)
          return paymentDto(updated!)
        }

        const [planPrice] = await tx
          .select()
          .from(planPrices)
          .where(eq(planPrices.id, checkout.planPriceId))
          .limit(1)
        if (!planPrice || planPrice.currency !== checkout.currency)
          throw new BillingStoreError('PLAN_PRICE_UNAVAILABLE')
        const [subscription] = await tx
          .select()
          .from(subscriptions)
          .where(eq(subscriptions.id, payment.subscriptionId))
          .limit(1)
        if (!subscription || subscription.workspaceId !== payment.workspaceId)
          throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')
        if (['ACTIVE', 'PAST_DUE', 'GRACE_PERIOD'].includes(subscription.status))
          throw new BillingStoreError('SUBSCRIPTION_ALREADY_PAID')

        await tx
          .update(payments)
          .set({ status: 'SUCCEEDED', paidAt: paidAt.toISOString(), updatedAt: at.toISOString() })
          .where(eq(payments.id, payment.id))
        await tx
          .update(checkoutAttempts)
          .set({ status: 'SUCCEEDED', updatedAt: at.toISOString() })
          .where(eq(checkoutAttempts.id, checkout.id))
        await tx
          .update(subscriptions)
          .set({
            planId: planPrice.planId,
            status: 'ACTIVE',
            currentPeriodStart: paidAt.toISOString(),
            currentPeriodEnd: periodEnd(paidAt, planPrice.billingPeriod),
            cancelAtPeriodEnd: false,
            canceledAt: null,
            provider,
            providerStateUpdatedAt: at.toISOString(),
            updatedAt: at.toISOString(),
          })
          .where(eq(subscriptions.id, payment.subscriptionId))
        await tx
          .insert(subscriptionItems)
          .values({
            id: `sit_${randomUUID()}`,
            workspaceId: payment.workspaceId,
            subscriptionId: payment.subscriptionId,
            type: 'BASE_PLAN',
            planPriceId: checkout.planPriceId,
            integrationSlotPriceId: null,
            aiRequestPackPriceId: null,
            quantity: 1,
            createdAt: at.toISOString(),
            updatedAt: at.toISOString(),
          })
          .onConflictDoUpdate({
            target: [subscriptionItems.subscriptionId, subscriptionItems.type],
            set: {
              planPriceId: checkout.planPriceId,
              integrationSlotPriceId: null,
              aiRequestPackPriceId: null,
              quantity: 1,
              updatedAt: at.toISOString(),
            },
          })
        if (checkout.integrationSlotQuantity > 0 && checkout.integrationSlotPriceId) {
          await tx
            .insert(subscriptionItems)
            .values({
              id: `sit_${randomUUID()}`,
              workspaceId: payment.workspaceId,
              subscriptionId: payment.subscriptionId,
              type: 'CRM_SLOT',
              planPriceId: null,
              integrationSlotPriceId: checkout.integrationSlotPriceId,
              aiRequestPackPriceId: null,
              quantity: checkout.integrationSlotQuantity,
              createdAt: at.toISOString(),
              updatedAt: at.toISOString(),
            })
            .onConflictDoUpdate({
              target: [subscriptionItems.subscriptionId, subscriptionItems.type],
              set: {
                planPriceId: null,
                integrationSlotPriceId: checkout.integrationSlotPriceId,
                aiRequestPackPriceId: null,
                quantity: checkout.integrationSlotQuantity,
                updatedAt: at.toISOString(),
              },
            })
        } else {
          await tx
            .delete(subscriptionItems)
            .where(
              and(
                eq(subscriptionItems.subscriptionId, payment.subscriptionId),
                eq(subscriptionItems.type, 'CRM_SLOT'),
              ),
            )
        }
        if (checkout.aiRequestPackQuantity > 0 && checkout.aiRequestPackPriceId) {
          await tx
            .insert(subscriptionItems)
            .values({
              id: `sit_${randomUUID()}`,
              workspaceId: payment.workspaceId,
              subscriptionId: payment.subscriptionId,
              type: 'AI_REQUEST_PACK',
              planPriceId: null,
              integrationSlotPriceId: null,
              aiRequestPackPriceId: checkout.aiRequestPackPriceId,
              quantity: checkout.aiRequestPackQuantity,
              createdAt: at.toISOString(),
              updatedAt: at.toISOString(),
            })
            .onConflictDoUpdate({
              target: [subscriptionItems.subscriptionId, subscriptionItems.type],
              set: {
                planPriceId: null,
                integrationSlotPriceId: null,
                aiRequestPackPriceId: checkout.aiRequestPackPriceId,
                quantity: checkout.aiRequestPackQuantity,
                updatedAt: at.toISOString(),
              },
            })
        } else {
          await tx
            .delete(subscriptionItems)
            .where(
              and(
                eq(subscriptionItems.subscriptionId, payment.subscriptionId),
                eq(subscriptionItems.type, 'AI_REQUEST_PACK'),
              ),
            )
        }

        const [plan] = await tx
          .select({ code: plans.code })
          .from(plans)
          .where(eq(plans.id, planPrice.planId))
          .limit(1)
        if (!plan || !PLAN_CODES.includes(plan.code as PlanCode))
          throw new BillingStoreError('PLAN_PRICE_UNAVAILABLE')
        const [workspace] = await tx
          .select({
            maxBusinessConnections: workspaces.maxBusinessConnections,
            expectedBusinessSources: workspaces.expectedBusinessSources,
          })
          .from(workspaces)
          .where(eq(workspaces.id, payment.workspaceId))
          .limit(1)
        if (workspace && workspace.maxBusinessConnections !== OPERATOR_UNLIMITED) {
          const maxBusinessConnections = planConnectionLimit(
            plan.code as PlanCode,
            checkout.integrationSlotQuantity,
            planPrice.catalogVersion,
          )
          const seats = planSeatAllowance(planPrice.catalogVersion, plan.code as PlanCode)
          await tx
            .update(workspaces)
            .set({
              maxBusinessConnections,
              // 2026-11 and 2026-12 plans include their seats; 2026-10 keeps the workspace's own.
              ...(seats === null ? {} : { maxUsers: seats }),
              expectedBusinessSources:
                workspace.expectedBusinessSources === null
                  ? null
                  : Math.min(workspace.expectedBusinessSources, maxBusinessConnections),
              aiEnabled: true,
            })
            .where(eq(workspaces.id, payment.workspaceId))
        }
      } else if (snapshot.providerState === 'canceled') {
        await tx
          .update(payments)
          .set({ status: 'FAILED', updatedAt: at.toISOString() })
          .where(eq(payments.id, payment.id))
        await tx
          .update(checkoutAttempts)
          .set({ status: 'CANCELED', updatedAt: at.toISOString() })
          .where(eq(checkoutAttempts.id, payment.checkoutAttemptId))
        const [subscription] = await tx
          .select()
          .from(subscriptions)
          .where(eq(subscriptions.workspaceId, payment.workspaceId))
          .limit(1)
        // A declined add-on purchase leaves the already paid period untouched.
        if (checkout.kind === 'ADDON') {
          // no subscription change
        } else if (subscription?.status === 'ACTIVE') {
          assertSubscriptionTransition('ACTIVE', 'PAST_DUE')
          await tx
            .update(subscriptions)
            .set({ status: 'PAST_DUE', updatedAt: at.toISOString() })
            .where(eq(subscriptions.id, subscription.id))
        } else if (subscription?.status === 'PAST_DUE') {
          assertSubscriptionTransition('PAST_DUE', 'GRACE_PERIOD')
          await tx
            .update(subscriptions)
            .set({ status: 'GRACE_PERIOD', updatedAt: at.toISOString() })
            .where(eq(subscriptions.id, subscription.id))
        }
      } else {
        await tx
          .update(payments)
          .set({ status: 'PENDING', updatedAt: at.toISOString() })
          .where(eq(payments.id, payment.id))
      }

      const [updated] = await tx.select().from(payments).where(eq(payments.id, payment.id)).limit(1)
      return paymentDto(updated!)
    })
  }

  /**
   * Adds the paid extra CRMs/AI packs to the current period without moving its end. If the period
   * the customer paid for is no longer active (it lapsed while the bank was confirming), the payment
   * is still recorded so it can be refunded, but nothing is granted.
   */
  private async applyAddonPayment(
    tx: Parameters<Parameters<AeraDatabase['transaction']>[0]>[0],
    input: {
      payment: typeof payments.$inferSelect
      checkout: typeof checkoutAttempts.$inferSelect
      paidAt: Date
      at: Date
    },
  ): Promise<void> {
    const { payment, checkout, paidAt, at } = input
    await tx
      .update(payments)
      .set({ status: 'SUCCEEDED', paidAt: paidAt.toISOString(), updatedAt: at.toISOString() })
      .where(eq(payments.id, payment.id))
    await tx
      .update(checkoutAttempts)
      .set({ status: 'SUCCEEDED', updatedAt: at.toISOString() })
      .where(eq(checkoutAttempts.id, checkout.id))

    const [subscription] = await tx
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.id, payment.subscriptionId))
      .limit(1)
    if (
      !subscription ||
      subscription.workspaceId !== payment.workspaceId ||
      !['ACTIVE', 'PAST_DUE', 'GRACE_PERIOD'].includes(subscription.status) ||
      !subscription.currentPeriodEnd ||
      !checkout.addonPeriodEnd ||
      new Date(subscription.currentPeriodEnd).getTime() <
        new Date(checkout.addonPeriodEnd).getTime()
    ) {
      console.error(
        `[billing] add-on payment ${payment.id} arrived after its period ended; refund it manually`,
      )
      return
    }

    const addItem = async (
      type: 'CRM_SLOT' | 'AI_REQUEST_PACK',
      quantity: number,
      priceId: string | null,
    ) => {
      if (quantity <= 0 || !priceId) return
      await tx
        .insert(subscriptionItems)
        .values({
          id: `sit_${randomUUID()}`,
          workspaceId: payment.workspaceId,
          subscriptionId: subscription.id,
          type,
          planPriceId: null,
          integrationSlotPriceId: type === 'CRM_SLOT' ? priceId : null,
          aiRequestPackPriceId: type === 'AI_REQUEST_PACK' ? priceId : null,
          quantity,
          createdAt: at.toISOString(),
          updatedAt: at.toISOString(),
        })
        .onConflictDoUpdate({
          target: [subscriptionItems.subscriptionId, subscriptionItems.type],
          set: {
            ...(type === 'CRM_SLOT'
              ? { integrationSlotPriceId: priceId }
              : { aiRequestPackPriceId: priceId }),
            quantity: sql`${subscriptionItems.quantity} + ${quantity}`,
            updatedAt: at.toISOString(),
          },
        })
    }
    await addItem('CRM_SLOT', checkout.integrationSlotQuantity, checkout.integrationSlotPriceId)
    await addItem('AI_REQUEST_PACK', checkout.aiRequestPackQuantity, checkout.aiRequestPackPriceId)

    if (checkout.integrationSlotQuantity > 0) {
      const [plan] = await tx
        .select({ code: plans.code, catalogVersion: planPrices.catalogVersion })
        .from(planPrices)
        .innerJoin(plans, eq(plans.id, planPrices.planId))
        .where(eq(planPrices.id, checkout.planPriceId))
        .limit(1)
      const [crm] = await tx
        .select({ quantity: subscriptionItems.quantity })
        .from(subscriptionItems)
        .where(
          and(
            eq(subscriptionItems.subscriptionId, subscription.id),
            eq(subscriptionItems.type, 'CRM_SLOT'),
          ),
        )
        .limit(1)
      const [workspace] = await tx
        .select({ maxBusinessConnections: workspaces.maxBusinessConnections })
        .from(workspaces)
        .where(eq(workspaces.id, payment.workspaceId))
        .limit(1)
      if (
        plan &&
        PLAN_CODES.includes(plan.code as PlanCode) &&
        workspace &&
        workspace.maxBusinessConnections !== OPERATOR_UNLIMITED
      )
        await tx
          .update(workspaces)
          .set({
            maxBusinessConnections: planConnectionLimit(
              plan.code as PlanCode,
              crm?.quantity ?? 0,
              plan.catalogVersion,
            ),
          })
          .where(eq(workspaces.id, payment.workspaceId))
    }
  }

  private async existingCheckoutContext(
    existing: typeof checkoutAttempts.$inferSelect,
    input: BillingCheckoutSelection,
    fingerprint: string,
  ): Promise<BillingCheckoutContext> {
    if (existing.requestFingerprint !== fingerprint)
      throw new BillingStoreError('CHECKOUT_IDEMPOTENCY_CONFLICT')
    const subscription = existing.subscriptionId
      ? await this.subscriptionById(existing.subscriptionId)
      : await this.ensureSubscription(input.workspaceId, input.at)
    const [price] = await this.db
      .select({ code: plans.code, billingPeriod: planPrices.billingPeriod })
      .from(planPrices)
      .innerJoin(plans, eq(plans.id, planPrices.planId))
      .where(eq(planPrices.id, existing.planPriceId))
      .limit(1)
    return {
      checkout: checkoutDto(existing),
      subscription,
      planCode: (price?.code ?? input.planCode) as PlanCode,
      billingPeriod: price?.billingPeriod ?? input.billingPeriod ?? 'MONTH',
    }
  }

  private assertAttachedPayment(
    existing: typeof payments.$inferSelect,
    checkout: typeof checkoutAttempts.$inferSelect,
  ): Payment {
    if (
      existing.workspaceId !== checkout.workspaceId ||
      existing.subscriptionId !== checkout.subscriptionId ||
      existing.checkoutAttemptId !== checkout.id ||
      existing.provider !== checkout.provider ||
      existing.currency !== checkout.currency ||
      existing.amountMinor !== checkout.amountMinor ||
      (checkout.providerCheckoutId !== null &&
        existing.providerPaymentId !== checkout.providerCheckoutId)
    )
      throw new BillingStoreError('PROVIDER_PAYMENT_CONFLICT')
    return paymentDto(existing)
  }

  private async ensureSubscription(workspaceId: string, at: Date): Promise<Subscription> {
    const [existing] = await this.db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, workspaceId))
      .limit(1)
    if (existing) return subscriptionDto(existing)
    const timestamp = at.toISOString()
    const rows = await this.db
      .insert(subscriptions)
      .values({
        id: `sub_${randomUUID()}`,
        workspaceId,
        planId: null,
        status: 'NONE',
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .onConflictDoNothing({ target: subscriptions.workspaceId })
      .returning()
    if (rows[0]) return subscriptionDto(rows[0])
    const [concurrent] = await this.db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, workspaceId))
      .limit(1)
    return subscriptionDto(concurrent!)
  }

  private async subscriptionById(id: string): Promise<Subscription> {
    const [row] = await this.db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.id, id))
      .limit(1)
    if (!row) throw new BillingStoreError('CHECKOUT_NOT_FOUND')
    return subscriptionDto(row)
  }
}
