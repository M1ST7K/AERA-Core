import type { PaymentRepository } from '@aera/billing'
import type {
  CheckoutAttempt,
  Payment,
  PaymentAttempt,
  PaymentWebhookEvent,
  SubscriptionChangeRequest,
} from '@aera/domain'
import { and, desc, eq, inArray, ne } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function checkout(row: typeof s.checkoutAttempts.$inferSelect): CheckoutAttempt {
  const keep = row.keepIntegrationIds
  if (!Array.isArray(keep) || !keep.every((value) => typeof value === 'string'))
    throw new Error('Checkout keepIntegrationIds is invalid')
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subscriptionId: row.subscriptionId,
    idempotencyKey: row.idempotencyKey,
    requestFingerprint: row.requestFingerprint,
    planId: row.planId,
    planPriceId: row.planPriceId,
    crmAddonPriceId: row.crmAddonPriceId,
    extraCrmSlots: row.extraCrmSlots as CheckoutAttempt['extraCrmSlots'],
    keepIntegrationIds: [...keep],
    billingPeriod: row.billingPeriod,
    amountMinor: row.amountMinor,
    currency: row.currency as 'RUB',
    provider: row.provider,
    status: row.status,
    providerSessionId: row.providerSessionId,
    redirectUrl: row.redirectUrl,
    expiresAt: isoOrNull(row.expiresAt),
    completedAt: isoOrNull(row.completedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function payment(row: typeof s.payments.$inferSelect): Payment {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subscriptionId: row.subscriptionId,
    checkoutAttemptId: row.checkoutAttemptId,
    provider: row.provider,
    providerPaymentId: row.providerPaymentId,
    providerInvoiceId: row.providerInvoiceId,
    amountMinor: row.amountMinor,
    currency: row.currency as 'RUB',
    status: row.status,
    refundedAmountMinor: row.refundedAmountMinor,
    documentUrl: row.documentUrl,
    createdAt: iso(row.createdAt),
    paidAt: isoOrNull(row.paidAt),
    failedAt: isoOrNull(row.failedAt),
    updatedAt: iso(row.updatedAt),
  }
}

function subscriptionChange(
  row: typeof s.subscriptionChangeRequests.$inferSelect,
): SubscriptionChangeRequest {
  const keep = row.keepIntegrationIds
  if (!Array.isArray(keep) || !keep.every((value) => typeof value === 'string'))
    throw new Error('Subscription change keepIntegrationIds is invalid')
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subscriptionId: row.subscriptionId,
    idempotencyKey: row.idempotencyKey,
    requestFingerprint: row.requestFingerprint,
    mode: row.mode,
    status: row.status,
    fromPlanPriceId: row.fromPlanPriceId,
    fromAddonPriceId: row.fromAddonPriceId,
    fromTotalCrmSlots: row.fromTotalCrmSlots,
    targetPlanId: row.targetPlanId,
    targetPlanPriceId: row.targetPlanPriceId,
    targetAddonPriceId: row.targetAddonPriceId,
    targetExtraCrmSlots: row.targetExtraCrmSlots as SubscriptionChangeRequest['targetExtraCrmSlots'],
    targetTotalCrmSlots: row.targetTotalCrmSlots,
    keepIntegrationIds: [...keep],
    provider: row.provider,
    providerChangeId: row.providerChangeId,
    effectiveAt: isoOrNull(row.effectiveAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    appliedAt: isoOrNull(row.appliedAt),
  }
}

function webhookEvent(row: typeof s.paymentWebhookEvents.$inferSelect): PaymentWebhookEvent {
  return {
    id: row.id,
    provider: row.provider,
    providerEventId: row.providerEventId,
    type: row.type,
    payload: row.payload as Record<string, unknown>,
    receivedAt: iso(row.receivedAt),
    processedAt: isoOrNull(row.processedAt),
    status: row.status,
    error: row.error,
    attempts: row.attempts,
  }
}

export class DrizzlePaymentRepository implements PaymentRepository {
  constructor(private readonly db: AeraDatabase) {}

  private async assertCheckoutReferences(attempt: CheckoutAttempt): Promise<void> {
    const [subscriptionRow] = await this.db
      .select({ workspaceId: s.subscriptions.workspaceId })
      .from(s.subscriptions)
      .where(eq(s.subscriptions.id, attempt.subscriptionId))
      .limit(1)
    if (!subscriptionRow || subscriptionRow.workspaceId !== attempt.workspaceId)
      throw new Error('Checkout subscription is outside workspace')

    const [planPriceRow] = await this.db
      .select({
        planId: s.planPrices.planId,
        billingPeriod: s.planPrices.billingPeriod,
        currency: s.planPrices.currency,
        amountMinor: s.planPrices.amountMinor,
      })
      .from(s.planPrices)
      .where(eq(s.planPrices.id, attempt.planPriceId))
      .limit(1)
    if (
      !planPriceRow ||
      planPriceRow.planId !== attempt.planId ||
      planPriceRow.billingPeriod !== attempt.billingPeriod ||
      planPriceRow.currency !== attempt.currency
    )
      throw new Error('Checkout base price does not match selected plan')

    const uniqueKeep = [...new Set(attempt.keepIntegrationIds)]
    if (uniqueKeep.length !== attempt.keepIntegrationIds.length)
      throw new Error('Checkout keepIntegrationIds contains duplicates')

    const activeBusiness = await this.db
      .select({ id: s.connections.id })
      .from(s.connections)
      .where(
        and(
          eq(s.connections.workspaceId, attempt.workspaceId),
          eq(s.connections.kind, 'business'),
          ne(s.connections.status, 'disconnected'),
        ),
      )
    const activeIds = new Set(activeBusiness.map(({ id }) => id))
    if (uniqueKeep.some((id) => !activeIds.has(id)))
      throw new Error('Checkout keepIntegrationIds contains inactive CRM')

    const targetTotalCrmSlots = 1 + attempt.extraCrmSlots
    if (activeBusiness.length > targetTotalCrmSlots) {
      if (uniqueKeep.length !== targetTotalCrmSlots)
        throw new Error('Checkout CRM keep selection does not match target capacity')
    } else if (uniqueKeep.length > 0) {
      throw new Error('Checkout CRM keep selection is unnecessary')
    }

    if (attempt.extraCrmSlots === 0) {
      if (attempt.crmAddonPriceId !== null || planPriceRow.amountMinor !== attempt.amountMinor)
        throw new Error('Base checkout amount or CRM add-on reference is invalid')
      return
    }

    if (attempt.crmAddonPriceId === null)
      throw new Error('Checkout with extra CRM slots requires add-on price')
    const [addonRow] = await this.db
      .select({
        extraSlots: s.crmAddonPrices.extraSlots,
        billingPeriod: s.crmAddonPrices.billingPeriod,
        currency: s.crmAddonPrices.currency,
        amountMinor: s.crmAddonPrices.amountMinor,
      })
      .from(s.crmAddonPrices)
      .where(eq(s.crmAddonPrices.id, attempt.crmAddonPriceId))
      .limit(1)
    if (
      !addonRow ||
      addonRow.extraSlots !== attempt.extraCrmSlots ||
      addonRow.billingPeriod !== attempt.billingPeriod ||
      addonRow.currency !== attempt.currency ||
      planPriceRow.amountMinor + addonRow.amountMinor !== attempt.amountMinor
    )
      throw new Error('Checkout CRM add-on price or trusted amount does not match selection')
  }

  private async assertPaymentReferences(value: Payment): Promise<void> {
    const [subscriptionRow] = await this.db
      .select({ workspaceId: s.subscriptions.workspaceId })
      .from(s.subscriptions)
      .where(eq(s.subscriptions.id, value.subscriptionId))
      .limit(1)
    if (!subscriptionRow || subscriptionRow.workspaceId !== value.workspaceId)
      throw new Error('Payment subscription is outside workspace')

    if (value.checkoutAttemptId === null) return
    const [checkoutRow] = await this.db
      .select({
        workspaceId: s.checkoutAttempts.workspaceId,
        subscriptionId: s.checkoutAttempts.subscriptionId,
        amountMinor: s.checkoutAttempts.amountMinor,
        currency: s.checkoutAttempts.currency,
      })
      .from(s.checkoutAttempts)
      .where(eq(s.checkoutAttempts.id, value.checkoutAttemptId))
      .limit(1)
    if (
      !checkoutRow ||
      checkoutRow.workspaceId !== value.workspaceId ||
      checkoutRow.subscriptionId !== value.subscriptionId ||
      checkoutRow.amountMinor !== value.amountMinor ||
      checkoutRow.currency !== value.currency
    )
      throw new Error('Payment checkout is outside subscription workspace or amount snapshot')
  }

  async claimCheckoutAttempt(
    attempt: CheckoutAttempt,
  ): Promise<{
    outcome: 'CREATED' | 'EXISTING' | 'OPEN_CONFLICT'
    attempt: CheckoutAttempt
  }> {
    await this.assertCheckoutReferences(attempt)
    const [created] = await this.db
      .insert(s.checkoutAttempts)
      .values(attempt)
      .onConflictDoNothing()
      .returning()
    if (created) return { outcome: 'CREATED', attempt: checkout(created) }

    const [existing] = await this.db
      .select()
      .from(s.checkoutAttempts)
      .where(
        and(
          eq(s.checkoutAttempts.workspaceId, attempt.workspaceId),
          eq(s.checkoutAttempts.idempotencyKey, attempt.idempotencyKey),
        ),
      )
      .limit(1)
    if (existing) return { outcome: 'EXISTING', attempt: checkout(existing) }

    const [open] = await this.db
      .select()
      .from(s.checkoutAttempts)
      .where(
        and(
          eq(s.checkoutAttempts.workspaceId, attempt.workspaceId),
          inArray(s.checkoutAttempts.status, ['CREATED', 'PROVIDER_PENDING']),
        ),
      )
      .limit(1)
    if (open) return { outcome: 'OPEN_CONFLICT', attempt: checkout(open) }

    throw new Error('Checkout uniqueness conflict could not be resolved')
  }

  async saveCheckoutAttempt(attempt: CheckoutAttempt): Promise<void> {
    const [existing] = await this.db
      .select({
        workspaceId: s.checkoutAttempts.workspaceId,
        subscriptionId: s.checkoutAttempts.subscriptionId,
        idempotencyKey: s.checkoutAttempts.idempotencyKey,
        requestFingerprint: s.checkoutAttempts.requestFingerprint,
        provider: s.checkoutAttempts.provider,
      })
      .from(s.checkoutAttempts)
      .where(eq(s.checkoutAttempts.id, attempt.id))
      .limit(1)
    if (
      !existing ||
      existing.workspaceId !== attempt.workspaceId ||
      existing.subscriptionId !== attempt.subscriptionId ||
      existing.idempotencyKey !== attempt.idempotencyKey ||
      existing.requestFingerprint !== attempt.requestFingerprint ||
      existing.provider !== attempt.provider
    )
      throw new Error('Checkout attempt identity mutation rejected')

    await this.db
      .update(s.checkoutAttempts)
      .set({
        status: attempt.status,
        providerSessionId: attempt.providerSessionId,
        redirectUrl: attempt.redirectUrl,
        expiresAt: attempt.expiresAt,
        completedAt: attempt.completedAt,
        updatedAt: attempt.updatedAt,
      })
      .where(
        and(
          eq(s.checkoutAttempts.id, attempt.id),
          eq(s.checkoutAttempts.workspaceId, attempt.workspaceId),
        ),
      )
  }

  async getCheckoutAttempt(
    workspaceId: string,
    checkoutAttemptId: string,
  ): Promise<CheckoutAttempt | null> {
    const [row] = await this.db
      .select()
      .from(s.checkoutAttempts)
      .where(
        and(
          eq(s.checkoutAttempts.id, checkoutAttemptId),
          eq(s.checkoutAttempts.workspaceId, workspaceId),
        ),
      )
      .limit(1)
    return row ? checkout(row) : null
  }

  async getCheckoutAttemptByIdempotencyKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<CheckoutAttempt | null> {
    const [row] = await this.db
      .select()
      .from(s.checkoutAttempts)
      .where(
        and(
          eq(s.checkoutAttempts.workspaceId, workspaceId),
          eq(s.checkoutAttempts.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1)
    return row ? checkout(row) : null
  }

  async listPayments(workspaceId: string): Promise<Payment[]> {
    return (
      await this.db
        .select()
        .from(s.payments)
        .where(eq(s.payments.workspaceId, workspaceId))
        .orderBy(desc(s.payments.createdAt))
    ).map(payment)
  }

  async getPaymentByProviderId(
    provider: string,
    providerPaymentId: string,
  ): Promise<Payment | null> {
    const [row] = await this.db
      .select()
      .from(s.payments)
      .where(
        and(
          eq(s.payments.provider, provider),
          eq(s.payments.providerPaymentId, providerPaymentId),
        ),
      )
      .limit(1)
    return row ? payment(row) : null
  }

  async savePayment(value: Payment): Promise<void> {
    await this.assertPaymentReferences(value)
    const [existing] = await this.db
      .select({
        id: s.payments.id,
        workspaceId: s.payments.workspaceId,
        subscriptionId: s.payments.subscriptionId,
        amountMinor: s.payments.amountMinor,
        currency: s.payments.currency,
      })
      .from(s.payments)
      .where(
        and(
          eq(s.payments.provider, value.provider),
          eq(s.payments.providerPaymentId, value.providerPaymentId),
        ),
      )
      .limit(1)
    if (
      existing &&
      (existing.workspaceId !== value.workspaceId ||
        existing.subscriptionId !== value.subscriptionId ||
        existing.amountMinor !== value.amountMinor ||
        existing.currency !== value.currency)
    )
      throw new Error('Payment identity mutation rejected')

    await this.db
      .insert(s.payments)
      .values(value)
      .onConflictDoUpdate({
        target: [s.payments.provider, s.payments.providerPaymentId],
        set: {
          checkoutAttemptId: value.checkoutAttemptId,
          providerInvoiceId: value.providerInvoiceId,
          status: value.status,
          refundedAmountMinor: value.refundedAmountMinor,
          documentUrl: value.documentUrl,
          paidAt: value.paidAt,
          failedAt: value.failedAt,
          updatedAt: value.updatedAt,
        },
      })
  }

  async savePaymentAttempt(value: PaymentAttempt): Promise<void> {
    const [paymentRow] = await this.db
      .select({ workspaceId: s.payments.workspaceId })
      .from(s.payments)
      .where(eq(s.payments.id, value.paymentId))
      .limit(1)
    if (!paymentRow || paymentRow.workspaceId !== value.workspaceId)
      throw new Error('Payment attempt parent is outside workspace')

    const [existing] = await this.db
      .select({
        workspaceId: s.paymentAttempts.workspaceId,
        paymentId: s.paymentAttempts.paymentId,
      })
      .from(s.paymentAttempts)
      .where(
        and(
          eq(s.paymentAttempts.provider, value.provider),
          eq(s.paymentAttempts.providerAttemptId, value.providerAttemptId),
        ),
      )
      .limit(1)
    if (
      existing &&
      (existing.workspaceId !== value.workspaceId || existing.paymentId !== value.paymentId)
    )
      throw new Error('Payment attempt identity mutation rejected')

    await this.db
      .insert(s.paymentAttempts)
      .values(value)
      .onConflictDoUpdate({
        target: [s.paymentAttempts.provider, s.paymentAttempts.providerAttemptId],
        set: {
          status: value.status,
          failureCode: value.failureCode,
          startedAt: value.startedAt,
          finishedAt: value.finishedAt,
        },
      })
  }

  private async assertSubscriptionChangeReferences(
    request: SubscriptionChangeRequest,
  ): Promise<void> {
    const [subscriptionRow] = await this.db
      .select({ workspaceId: s.subscriptions.workspaceId, planId: s.subscriptions.planId })
      .from(s.subscriptions)
      .where(eq(s.subscriptions.id, request.subscriptionId))
      .limit(1)
    if (
      !subscriptionRow ||
      subscriptionRow.workspaceId !== request.workspaceId ||
      subscriptionRow.planId === null
    )
      throw new Error('Subscription change parent is outside workspace or has no paid plan')

    const items = await this.db
      .select({
        type: s.subscriptionItems.type,
        planPriceId: s.subscriptionItems.planPriceId,
        addonPriceId: s.subscriptionItems.addonPriceId,
        quantity: s.subscriptionItems.quantity,
      })
      .from(s.subscriptionItems)
      .where(
        and(
          eq(s.subscriptionItems.workspaceId, request.workspaceId),
          eq(s.subscriptionItems.subscriptionId, request.subscriptionId),
        ),
      )
    const baseItem = items.find((item) => item.type === 'BASE_PLAN')
    const crmItem = items.find((item) => item.type === 'CRM_SLOT')
    if (
      !baseItem ||
      !crmItem ||
      baseItem.planPriceId !== request.fromPlanPriceId ||
      crmItem.addonPriceId !== request.fromAddonPriceId ||
      crmItem.quantity !== request.fromTotalCrmSlots
    )
      throw new Error('Subscription change source snapshot does not match current configuration')

    const [fromPrice] = await this.db
      .select({
        planId: s.planPrices.planId,
        billingPeriod: s.planPrices.billingPeriod,
        currency: s.planPrices.currency,
      })
      .from(s.planPrices)
      .where(eq(s.planPrices.id, request.fromPlanPriceId))
      .limit(1)
    if (!fromPrice || fromPrice.planId !== subscriptionRow.planId)
      throw new Error('Subscription change source price does not match current plan')

    if (request.fromTotalCrmSlots === 1) {
      if (request.fromAddonPriceId !== null)
        throw new Error('Included source CRM capacity cannot reference add-on price')
    } else {
      if (request.fromAddonPriceId === null)
        throw new Error('Paid source CRM capacity requires add-on price')
      const [fromAddon] = await this.db
        .select({
          extraSlots: s.crmAddonPrices.extraSlots,
          billingPeriod: s.crmAddonPrices.billingPeriod,
          currency: s.crmAddonPrices.currency,
        })
        .from(s.crmAddonPrices)
        .where(eq(s.crmAddonPrices.id, request.fromAddonPriceId))
        .limit(1)
      if (
        !fromAddon ||
        fromAddon.extraSlots !== request.fromTotalCrmSlots - 1 ||
        fromAddon.billingPeriod !== fromPrice.billingPeriod ||
        fromAddon.currency !== fromPrice.currency
      )
        throw new Error('Subscription change source add-on does not match CRM capacity')
    }

    const [targetPrice] = await this.db
      .select({
        planId: s.planPrices.planId,
        billingPeriod: s.planPrices.billingPeriod,
        currency: s.planPrices.currency,
      })
      .from(s.planPrices)
      .where(eq(s.planPrices.id, request.targetPlanPriceId))
      .limit(1)
    if (
      !targetPrice ||
      targetPrice.planId !== request.targetPlanId ||
      targetPrice.billingPeriod !== fromPrice.billingPeriod ||
      targetPrice.currency !== fromPrice.currency
    )
      throw new Error('Subscription change target price does not match target plan')

    if (request.targetExtraCrmSlots === 0) {
      if (request.targetAddonPriceId !== null)
        throw new Error('Base target CRM capacity cannot reference add-on price')
    } else {
      if (request.targetAddonPriceId === null)
        throw new Error('Paid target CRM capacity requires add-on price')
      const [targetAddon] = await this.db
        .select({
          extraSlots: s.crmAddonPrices.extraSlots,
          billingPeriod: s.crmAddonPrices.billingPeriod,
          currency: s.crmAddonPrices.currency,
        })
        .from(s.crmAddonPrices)
        .where(eq(s.crmAddonPrices.id, request.targetAddonPriceId))
        .limit(1)
      if (
        !targetAddon ||
        targetAddon.extraSlots !== request.targetExtraCrmSlots ||
        targetAddon.billingPeriod !== targetPrice.billingPeriod ||
        targetAddon.currency !== targetPrice.currency
      )
        throw new Error('Subscription change target add-on does not match CRM capacity')
    }

    if (request.targetTotalCrmSlots !== 1 + request.targetExtraCrmSlots)
      throw new Error('Subscription change target total CRM capacity is invalid')

    const uniqueKeep = [...new Set(request.keepIntegrationIds)]
    if (uniqueKeep.length !== request.keepIntegrationIds.length)
      throw new Error('Subscription change keepIntegrationIds contains duplicates')
    if (uniqueKeep.length > 0) {
      const rows = await this.db
        .select({
          id: s.connections.id,
          kind: s.connections.kind,
          status: s.connections.status,
        })
        .from(s.connections)
        .where(
          and(
            eq(s.connections.workspaceId, request.workspaceId),
            inArray(s.connections.id, uniqueKeep),
          ),
        )
      if (
        rows.length !== uniqueKeep.length ||
        rows.some((row) => row.kind !== 'business' || row.status === 'disconnected')
      )
        throw new Error('Subscription change keepIntegrationIds contains inactive CRM')
    }
  }

  async claimSubscriptionChange(
    request: SubscriptionChangeRequest,
  ): Promise<{
    outcome: 'CREATED' | 'EXISTING' | 'PENDING_CONFLICT'
    request: SubscriptionChangeRequest
  }> {
    await this.assertSubscriptionChangeReferences(request)
    const [created] = await this.db
      .insert(s.subscriptionChangeRequests)
      .values(request)
      .onConflictDoNothing()
      .returning()
    if (created) return { outcome: 'CREATED', request: subscriptionChange(created) }

    const [existing] = await this.db
      .select()
      .from(s.subscriptionChangeRequests)
      .where(
        and(
          eq(s.subscriptionChangeRequests.workspaceId, request.workspaceId),
          eq(s.subscriptionChangeRequests.idempotencyKey, request.idempotencyKey),
        ),
      )
      .limit(1)
    if (existing) return { outcome: 'EXISTING', request: subscriptionChange(existing) }

    const [pending] = await this.db
      .select()
      .from(s.subscriptionChangeRequests)
      .where(
        and(
          eq(s.subscriptionChangeRequests.workspaceId, request.workspaceId),
          inArray(s.subscriptionChangeRequests.status, ['REQUESTED', 'PROVIDER_ACCEPTED']),
        ),
      )
      .limit(1)
    if (pending)
      return { outcome: 'PENDING_CONFLICT', request: subscriptionChange(pending) }

    throw new Error('Subscription change uniqueness conflict could not be resolved')
  }

  async saveSubscriptionChange(request: SubscriptionChangeRequest): Promise<void> {
    const [existing] = await this.db
      .select({
        workspaceId: s.subscriptionChangeRequests.workspaceId,
        subscriptionId: s.subscriptionChangeRequests.subscriptionId,
        idempotencyKey: s.subscriptionChangeRequests.idempotencyKey,
        requestFingerprint: s.subscriptionChangeRequests.requestFingerprint,
        provider: s.subscriptionChangeRequests.provider,
      })
      .from(s.subscriptionChangeRequests)
      .where(eq(s.subscriptionChangeRequests.id, request.id))
      .limit(1)
    if (
      !existing ||
      existing.workspaceId !== request.workspaceId ||
      existing.subscriptionId !== request.subscriptionId ||
      existing.idempotencyKey !== request.idempotencyKey ||
      existing.requestFingerprint !== request.requestFingerprint ||
      existing.provider !== request.provider
    )
      throw new Error('Subscription change identity mutation rejected')

    await this.db
      .update(s.subscriptionChangeRequests)
      .set({
        mode: request.mode,
        status: request.status,
        providerChangeId: request.providerChangeId,
        effectiveAt: request.effectiveAt,
        updatedAt: request.updatedAt,
        appliedAt: request.appliedAt,
      })
      .where(eq(s.subscriptionChangeRequests.id, request.id))
  }

  async getSubscriptionChange(
    workspaceId: string,
    changeRequestId: string,
  ): Promise<SubscriptionChangeRequest | null> {
    const [row] = await this.db
      .select()
      .from(s.subscriptionChangeRequests)
      .where(
        and(
          eq(s.subscriptionChangeRequests.workspaceId, workspaceId),
          eq(s.subscriptionChangeRequests.id, changeRequestId),
        ),
      )
      .limit(1)
    return row ? subscriptionChange(row) : null
  }

  async getSubscriptionChangeByIdempotencyKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<SubscriptionChangeRequest | null> {
    const [row] = await this.db
      .select()
      .from(s.subscriptionChangeRequests)
      .where(
        and(
          eq(s.subscriptionChangeRequests.workspaceId, workspaceId),
          eq(s.subscriptionChangeRequests.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1)
    return row ? subscriptionChange(row) : null
  }

  async getPendingSubscriptionChange(
    workspaceId: string,
  ): Promise<SubscriptionChangeRequest | null> {
    const rows = await this.db
      .select()
      .from(s.subscriptionChangeRequests)
      .where(eq(s.subscriptionChangeRequests.workspaceId, workspaceId))
      .orderBy(desc(s.subscriptionChangeRequests.createdAt))
    const row = rows.find(
      (candidate) =>
        candidate.status === 'REQUESTED' || candidate.status === 'PROVIDER_ACCEPTED',
    )
    return row ? subscriptionChange(row) : null
  }

  async claimWebhookEvent(
    event: PaymentWebhookEvent,
  ): Promise<{ outcome: 'CREATED' | 'EXISTING'; event: PaymentWebhookEvent }> {
    const [created] = await this.db
      .insert(s.paymentWebhookEvents)
      .values(event)
      .onConflictDoNothing({
        target: [
          s.paymentWebhookEvents.provider,
          s.paymentWebhookEvents.providerEventId,
        ],
      })
      .returning()
    if (created) return { outcome: 'CREATED', event: webhookEvent(created) }

    const [existing] = await this.db
      .select()
      .from(s.paymentWebhookEvents)
      .where(
        and(
          eq(s.paymentWebhookEvents.provider, event.provider),
          eq(s.paymentWebhookEvents.providerEventId, event.providerEventId),
        ),
      )
      .limit(1)
    if (!existing) throw new Error('Webhook idempotency conflict could not be resolved')
    return { outcome: 'EXISTING', event: webhookEvent(existing) }
  }

  async saveWebhookEvent(event: PaymentWebhookEvent): Promise<void> {
    await this.db
      .update(s.paymentWebhookEvents)
      .set({
        type: event.type,
        payload: event.payload,
        processedAt: event.processedAt,
        status: event.status,
        error: event.error,
        attempts: event.attempts,
      })
      .where(
        and(
          eq(s.paymentWebhookEvents.provider, event.provider),
          eq(s.paymentWebhookEvents.providerEventId, event.providerEventId),
        ),
      )
  }
}
