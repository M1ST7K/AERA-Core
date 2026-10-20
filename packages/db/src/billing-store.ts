import { createHash, randomUUID } from 'node:crypto'
import {
  addonsWithinPlan,
  AI_REQUEST_PACK_SIZE,
  assertSubscriptionTransition,
  isAddonQuantity,
  isBillingCurrency,
  isBillingPeriod,
  MAX_ADDON_QUANTITY,
  OPERATOR_UNLIMITED,
  PLAN_CODES,
  planConnectionLimit,
  type BillingCurrency,
  type BillingPeriod,
  type CheckoutAttempt,
  type Payment,
  type PaymentWebhookEvent,
  type PlanCode,
  type Subscription,
} from '@aera/domain'
import { and, eq, gt, isNull, lte, or } from 'drizzle-orm'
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

export const PERSISTED_PAYMENT_PROVIDERS = ['YOOKASSA', 'TBANK', 'CLOUDPAYMENTS'] as const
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

    const fingerprint = checkoutFingerprint(
      input.planCode,
      input.integrationSlotQuantity,
      aiRequestPackQuantity,
      period,
      provider,
      currency,
    )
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
            eq(aiRequestPackPrices.unitRequests, AI_REQUEST_PACK_SIZE),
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

    const subscription = await this.ensureSubscription(input.workspaceId, input.at)
    if (['ACTIVE', 'PAST_DUE', 'GRACE_PERIOD'].includes(subscription.status))
      throw new BillingStoreError('SUBSCRIPTION_ALREADY_PAID')

    const amountMinor =
      planPrice.amountMinor +
      (slotPrice?.amountMinor ?? 0) * input.integrationSlotQuantity +
      (aiPackPrice?.amountMinor ?? 0) * aiRequestPackQuantity
    const id = `chk_${randomUUID()}`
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

      const [open] = await this.db
        .select({ id: checkoutAttempts.id })
        .from(checkoutAttempts)
        .where(
          and(
            eq(checkoutAttempts.workspaceId, input.workspaceId),
            or(
              eq(checkoutAttempts.status, 'CREATED'),
              eq(checkoutAttempts.status, 'PROVIDER_PENDING'),
            ),
          ),
        )
        .limit(1)
      if (open) throw new BillingStoreError('CHECKOUT_ALREADY_OPEN')
      throw error
    }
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
          )
          await tx
            .update(workspaces)
            .set({
              maxBusinessConnections,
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
        if (subscription?.status === 'ACTIVE') {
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
