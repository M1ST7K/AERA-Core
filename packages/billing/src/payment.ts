import { createHmac, timingSafeEqual } from 'node:crypto'
import type {
  BillingInvoice,
  CheckoutAttempt,
  Payment,
  PaymentAttempt,
  PaymentRefund,
  PaymentWebhookEvent,
  PlanCode,
} from '@aera/domain'
import { refundedPaymentStatus } from '@aera/domain'
import type { BillingFoundationService } from './index'

export type ProviderCheckoutSession = {
  providerSessionId: string
  redirectUrl: string
  expiresAt: string | null
}

export type PaymentWebhookRequest = {
  headers: Record<string, string | undefined>
  rawBody: string
}

export type VerifiedPaymentEvent =
  | {
      id: string
      type: 'checkout.succeeded'
      workspaceId: string
      checkoutAttemptId: string
      providerPaymentId: string
      providerInvoiceId: string
      providerAttemptId: string
      providerCustomerId: string
      providerSubscriptionId: string
      amountMinor: number
      currency: 'RUB'
      currentPeriodStart: string
      currentPeriodEnd: string
      occurredAt: string
    }
  | {
      id: string
      type: 'invoice.paid'
      workspaceId: string
      providerSubscriptionId: string
      providerPaymentId: string
      providerInvoiceId: string
      providerAttemptId: string
      amountMinor: number
      currency: 'RUB'
      currentPeriodStart: string
      currentPeriodEnd: string
      occurredAt: string
    }
  | {
      id: string
      type: 'invoice.payment_failed'
      workspaceId: string
      providerSubscriptionId: string
      providerPaymentId: string
      providerInvoiceId: string
      providerAttemptId: string
      amountMinor: number
      currency: 'RUB'
      failureCode: string
      occurredAt: string
    }
  | {
      id: string
      type: 'subscription.canceled'
      workspaceId: string
      providerSubscriptionId: string
      occurredAt: string
    }
  | {
      id: string
      type: 'refund.succeeded'
      workspaceId: string
      providerPaymentId: string
      refundAmountMinor: number
      occurredAt: string
    }

const WEBHOOK_PROCESSING_LEASE_MS = 5 * 60_000

export interface PaymentProvider {
  readonly name: string
  readonly configured: boolean
  createCheckout(input: {
    attemptId: string
    workspaceId: string
    amountMinor: number
    currency: 'RUB'
    returnUrl: string
  }): Promise<ProviderCheckoutSession>
  verifyWebhook(request: PaymentWebhookRequest): Promise<VerifiedPaymentEvent>
  scheduleCancellation(providerSubscriptionId: string): Promise<void>
  resumeSubscription(providerSubscriptionId: string): Promise<void>
}

export class PaymentProviderUnavailableError extends Error {
  readonly code = 'PAYMENT_PROVIDER_UNAVAILABLE'
  constructor() {
    super('Payment provider is not configured')
    this.name = 'PaymentProviderUnavailableError'
  }
}

export class PaymentWebhookInvalidError extends Error {
  readonly code = 'PAYMENT_WEBHOOK_INVALID'
  constructor() {
    super('Payment webhook verification failed')
    this.name = 'PaymentWebhookInvalidError'
  }
}

export const unconfiguredPaymentProvider: PaymentProvider = {
  name: 'unconfigured',
  configured: false,
  async createCheckout() {
    throw new PaymentProviderUnavailableError()
  },
  async verifyWebhook() {
    throw new PaymentProviderUnavailableError()
  },
  async scheduleCancellation() {
    throw new PaymentProviderUnavailableError()
  },
  async resumeSubscription() {
    throw new PaymentProviderUnavailableError()
  },
}

export interface PaymentRepository {
  findOpenCheckout(workspaceId: string, at: Date): Promise<CheckoutAttempt | null>
  getCheckoutAttempt(id: string): Promise<CheckoutAttempt | null>
  saveCheckoutAttempt(attempt: CheckoutAttempt): Promise<void>

  recordWebhook(event: PaymentWebhookEvent): Promise<PaymentWebhookEvent>
  claimWebhook(
    providerEventId: string,
    at: Date,
    processingLeaseMs: number,
  ): Promise<PaymentWebhookEvent | null>
  markWebhookProcessed(providerEventId: string, at: Date): Promise<void>
  markWebhookFailed(providerEventId: string, error: string, at: Date): Promise<void>

  getPaymentByProviderId(providerPaymentId: string): Promise<Payment | null>
  savePayment(payment: Payment): Promise<void>
  getInvoiceByProviderId(providerInvoiceId: string): Promise<BillingInvoice | null>
  saveInvoice(invoice: BillingInvoice): Promise<void>
  getPaymentAttemptByProviderId(providerAttemptId: string): Promise<PaymentAttempt | null>
  savePaymentAttempt(attempt: PaymentAttempt): Promise<void>
  applyRefund(input: {
    refund: PaymentRefund
    providerPaymentId: string
  }): Promise<Payment>
}

export class PaymentConflictError extends Error {
  readonly code = 'PAYMENT_CONFLICT'
}

export class PaymentService {
  constructor(
    private readonly repo: PaymentRepository,
    private readonly billing: BillingFoundationService,
    private readonly provider: PaymentProvider,
    private readonly ids: {
      checkout: () => string
      webhook: () => string
      payment: () => string
      invoice: () => string
      paymentAttempt: () => string
    },
  ) {}

  get providerConfigured(): boolean {
    return this.provider.configured
  }

  async createCheckout(input: {
    workspaceId: string
    actorUserId: string
    planCode: PlanCode
    returnUrl: string
    at: Date
  }): Promise<CheckoutAttempt> {
    const catalog = await this.billing.catalog(input.at)
    const selected = catalog.find(({ plan }) => plan.code === input.planCode)
    if (!selected) throw new PaymentConflictError('Plan is unavailable for checkout')

    const state = await this.billing.workspaceState(input.workspaceId)
    if (state.subscription?.status === 'ACTIVE')
      throw new PaymentConflictError('Active subscriptions use change-plan, not new checkout')

    const existing = await this.repo.findOpenCheckout(input.workspaceId, input.at)
    if (existing) {
      if (existing.planPriceId !== selected.price.id)
        throw new PaymentConflictError('Another checkout is already open for this workspace')
      if (existing.status === 'REDIRECTED') return existing
      throw new PaymentConflictError('Checkout creation is already in progress')
    }

    const createdAt = input.at.toISOString()
    let attempt: CheckoutAttempt = {
      id: this.ids.checkout(),
      workspaceId: input.workspaceId,
      actorUserId: input.actorUserId,
      planId: selected.plan.id,
      planCode: selected.plan.code,
      planPriceId: selected.price.id,
      amountMinor: selected.price.amountMinor,
      currency: selected.price.currency,
      status: 'CREATED',
      providerSessionId: null,
      redirectUrl: null,
      createdAt,
      expiresAt: null,
      completedAt: null,
      failureCode: null,
    }
    try {
      await this.repo.saveCheckoutAttempt(attempt)
    } catch (error) {
      const winner = await this.repo.findOpenCheckout(input.workspaceId, input.at)
      if (winner?.planPriceId === selected.price.id && winner.status === 'REDIRECTED') return winner
      if (winner) throw new PaymentConflictError('Another checkout is already open for this workspace')
      throw error
    }

    try {
      const session = await this.provider.createCheckout({
        attemptId: attempt.id,
        workspaceId: input.workspaceId,
        amountMinor: attempt.amountMinor,
        currency: attempt.currency,
        returnUrl: input.returnUrl,
      })
      attempt = {
        ...attempt,
        status: 'REDIRECTED',
        providerSessionId: session.providerSessionId,
        redirectUrl: session.redirectUrl,
        expiresAt: session.expiresAt,
      }
      await this.repo.saveCheckoutAttempt(attempt)
      return attempt
    } catch (error) {
      attempt = {
        ...attempt,
        status: 'FAILED',
        failureCode:
          error instanceof PaymentProviderUnavailableError ? error.code : 'PROVIDER_CHECKOUT_FAILED',
        completedAt: input.at.toISOString(),
      }
      await this.repo.saveCheckoutAttempt(attempt)
      throw error
    }
  }

  async checkoutStatus(workspaceId: string, checkoutId: string): Promise<CheckoutAttempt> {
    const attempt = await this.repo.getCheckoutAttempt(checkoutId)
    if (!attempt || attempt.workspaceId !== workspaceId)
      throw new PaymentConflictError('Checkout attempt not found')
    return attempt
  }

  async handleWebhook(request: PaymentWebhookRequest, receivedAt: Date): Promise<{
    processed: boolean
    duplicate: boolean
    eventId: string
  }> {
    const verified = await this.provider.verifyWebhook(request)
    const payload = JSON.parse(JSON.stringify(verified)) as Record<string, unknown>
    const recorded = await this.repo.recordWebhook({
      id: this.ids.webhook(),
      workspaceId: verified.workspaceId,
      provider: this.provider.name,
      providerEventId: verified.id,
      type: verified.type,
      payload,
      receivedAt: receivedAt.toISOString(),
      processingStartedAt: null,
      processedAt: null,
      status: 'RECEIVED',
      error: null,
      attempts: 0,
    })
    if (
      recorded.workspaceId !== verified.workspaceId ||
      recorded.provider !== this.provider.name ||
      recorded.type !== verified.type
    )
      throw new PaymentConflictError('Provider event id collides with another verified event')

    const claimed = await this.repo.claimWebhook(
      verified.id,
      receivedAt,
      WEBHOOK_PROCESSING_LEASE_MS,
    )
    if (!claimed)
      return {
        processed: recorded.status === 'PROCESSED',
        duplicate: true,
        eventId: recorded.id,
      }

    try {
      await this.applyVerifiedEvent(verified)
      await this.repo.markWebhookProcessed(verified.id, receivedAt)
      return { processed: true, duplicate: claimed.attempts > 1, eventId: claimed.id }
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : 'UNKNOWN'
      await this.repo.markWebhookFailed(verified.id, message, receivedAt)
      throw error
    }
  }

  async requestCancellation(workspaceId: string, at: Date) {
    const state = await this.billing.workspaceState(workspaceId)
    const subscription = state.subscription
    if (!subscription?.providerSubscriptionId)
      throw new PaymentConflictError('Paid subscription is not configured')
    await this.provider.scheduleCancellation(subscription.providerSubscriptionId)
    return this.billing.scheduleCancellation(workspaceId, at)
  }

  async requestResume(workspaceId: string, at: Date) {
    const state = await this.billing.workspaceState(workspaceId)
    const subscription = state.subscription
    if (!subscription?.providerSubscriptionId)
      throw new PaymentConflictError('Paid subscription is not configured')
    await this.provider.resumeSubscription(subscription.providerSubscriptionId)
    return this.billing.resumeSubscription(workspaceId, at)
  }

  private async applyVerifiedEvent(event: VerifiedPaymentEvent): Promise<void> {
    if (event.type === 'checkout.succeeded') return this.applyCheckoutSucceeded(event)
    if (event.type === 'invoice.paid') return this.applyInvoicePaid(event)
    if (event.type === 'invoice.payment_failed') return this.applyInvoiceFailed(event)
    if (event.type === 'subscription.canceled') {
      await this.billing.markCanceled({
        workspaceId: event.workspaceId,
        providerSubscriptionId: event.providerSubscriptionId,
        at: new Date(event.occurredAt),
      })
      return
    }
    await this.applyRefund(event)
  }

  private async applyCheckoutSucceeded(
    event: Extract<VerifiedPaymentEvent, { type: 'checkout.succeeded' }>,
  ): Promise<void> {
    const checkout = await this.repo.getCheckoutAttempt(event.checkoutAttemptId)
    if (!checkout || checkout.workspaceId !== event.workspaceId)
      throw new PaymentConflictError('Verified payment references unknown checkout')
    if (checkout.amountMinor !== event.amountMinor || checkout.currency !== event.currency)
      throw new PaymentConflictError('Verified payment amount does not match trusted checkout')
    if (checkout.status === 'CANCELED' || checkout.status === 'EXPIRED')
      throw new PaymentConflictError('Checkout is no longer payable')

    const at = new Date(event.occurredAt)
    const state = await this.billing.activatePaidSubscription({
      workspaceId: event.workspaceId,
      planId: checkout.planId,
      planPriceId: checkout.planPriceId,
      providerCustomerId: event.providerCustomerId,
      providerSubscriptionId: event.providerSubscriptionId,
      currentPeriodStart: event.currentPeriodStart,
      currentPeriodEnd: event.currentPeriodEnd,
      at,
    })

    await this.persistSuccessfulCharge({
      event,
      subscriptionId: state.id,
      checkoutAttemptId: checkout.id,
      periodStart: event.currentPeriodStart,
      periodEnd: event.currentPeriodEnd,
    })

    await this.repo.saveCheckoutAttempt({
      ...checkout,
      status: 'SUCCEEDED',
      completedAt: event.occurredAt,
      failureCode: null,
    })
  }

  private async applyInvoicePaid(
    event: Extract<VerifiedPaymentEvent, { type: 'invoice.paid' }>,
  ): Promise<void> {
    const state = await this.billing.renewSubscription({
      workspaceId: event.workspaceId,
      providerSubscriptionId: event.providerSubscriptionId,
      currentPeriodStart: event.currentPeriodStart,
      currentPeriodEnd: event.currentPeriodEnd,
      at: new Date(event.occurredAt),
    })
    await this.persistSuccessfulCharge({
      event,
      subscriptionId: state.id,
      checkoutAttemptId: null,
      periodStart: event.currentPeriodStart,
      periodEnd: event.currentPeriodEnd,
    })
  }

  private async applyInvoiceFailed(
    event: Extract<VerifiedPaymentEvent, { type: 'invoice.payment_failed' }>,
  ): Promise<void> {
    const state = await this.billing.markPastDue({
      workspaceId: event.workspaceId,
      providerSubscriptionId: event.providerSubscriptionId,
      at: new Date(event.occurredAt),
    })
    const invoice = await this.invoiceFor({
      workspaceId: event.workspaceId,
      subscriptionId: state.id,
      providerInvoiceId: event.providerInvoiceId,
      amountMinor: event.amountMinor,
      currency: event.currency,
      status: 'OPEN',
      periodStart: state.currentPeriodStart,
      periodEnd: state.currentPeriodEnd,
      createdAt: event.occurredAt,
      paidAt: null,
    })
    await this.repo.savePaymentAttempt({
      id:
        (await this.repo.getPaymentAttemptByProviderId(event.providerAttemptId))?.id ??
        this.ids.paymentAttempt(),
      workspaceId: event.workspaceId,
      invoiceId: invoice.id,
      providerAttemptId: event.providerAttemptId,
      status: 'FAILED',
      startedAt: event.occurredAt,
      finishedAt: event.occurredAt,
      failureCode: event.failureCode,
    })
    const existingPayment = await this.repo.getPaymentByProviderId(event.providerPaymentId)
    await this.repo.savePayment({
      id: existingPayment?.id ?? this.ids.payment(),
      workspaceId: event.workspaceId,
      subscriptionId: state.id,
      checkoutAttemptId: null,
      providerPaymentId: event.providerPaymentId,
      amountMinor: event.amountMinor,
      refundedMinor: existingPayment?.refundedMinor ?? 0,
      currency: event.currency,
      status: 'FAILED',
      createdAt: existingPayment?.createdAt ?? event.occurredAt,
      paidAt: existingPayment?.paidAt ?? null,
      failedAt: event.occurredAt,
    })
  }

  private async applyRefund(
    event: Extract<VerifiedPaymentEvent, { type: 'refund.succeeded' }>,
  ): Promise<void> {
    const payment = await this.repo.getPaymentByProviderId(event.providerPaymentId)
    if (!payment || payment.workspaceId !== event.workspaceId)
      throw new PaymentConflictError('Refund references unknown payment')
    await this.repo.applyRefund({
      providerPaymentId: event.providerPaymentId,
      refund: {
        id: `refund_${event.id}`,
        workspaceId: event.workspaceId,
        paymentId: payment.id,
        providerEventId: event.id,
        amountMinor: event.refundAmountMinor,
        occurredAt: event.occurredAt,
        createdAt: event.occurredAt,
      },
    })
  }

  private async persistSuccessfulCharge(input: {
    event:
      | Extract<VerifiedPaymentEvent, { type: 'checkout.succeeded' }>
      | Extract<VerifiedPaymentEvent, { type: 'invoice.paid' }>
    subscriptionId: string
    checkoutAttemptId: string | null
    periodStart: string
    periodEnd: string
  }): Promise<void> {
    const event = input.event
    const invoice = await this.invoiceFor({
      workspaceId: event.workspaceId,
      subscriptionId: input.subscriptionId,
      providerInvoiceId: event.providerInvoiceId,
      amountMinor: event.amountMinor,
      currency: event.currency,
      status: 'PAID',
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      createdAt: event.occurredAt,
      paidAt: event.occurredAt,
    })
    const existingPayment = await this.repo.getPaymentByProviderId(event.providerPaymentId)
    await this.repo.savePayment({
      id: existingPayment?.id ?? this.ids.payment(),
      workspaceId: event.workspaceId,
      subscriptionId: input.subscriptionId,
      checkoutAttemptId: input.checkoutAttemptId,
      providerPaymentId: event.providerPaymentId,
      amountMinor: event.amountMinor,
      refundedMinor: existingPayment?.refundedMinor ?? 0,
      currency: event.currency,
      status: 'SUCCEEDED',
      createdAt: existingPayment?.createdAt ?? event.occurredAt,
      paidAt: event.occurredAt,
      failedAt: null,
    })
    const existingAttempt = await this.repo.getPaymentAttemptByProviderId(event.providerAttemptId)
    await this.repo.savePaymentAttempt({
      id: existingAttempt?.id ?? this.ids.paymentAttempt(),
      workspaceId: event.workspaceId,
      invoiceId: invoice.id,
      providerAttemptId: event.providerAttemptId,
      status: 'SUCCEEDED',
      startedAt: existingAttempt?.startedAt ?? event.occurredAt,
      finishedAt: event.occurredAt,
      failureCode: null,
    })
  }

  private async invoiceFor(invoice: Omit<BillingInvoice, 'id'>): Promise<BillingInvoice> {
    const existing = await this.repo.getInvoiceByProviderId(invoice.providerInvoiceId)
    const next: BillingInvoice = existing
      ? { ...invoice, id: existing.id, createdAt: existing.createdAt }
      : { ...invoice, id: this.ids.invoice() }
    await this.repo.saveInvoice(next)
    return next
  }
}

export class MemoryPaymentRepository implements PaymentRepository {
  private readonly checkouts = new Map<string, CheckoutAttempt>()
  private readonly webhooks = new Map<string, PaymentWebhookEvent>()
  private readonly payments = new Map<string, Payment>()
  private readonly invoices = new Map<string, BillingInvoice>()
  private readonly attempts = new Map<string, PaymentAttempt>()
  private readonly refunds = new Map<string, PaymentRefund>()

  async findOpenCheckout(workspaceId: string, at: Date) {
    const found = [...this.checkouts.values()].find(
        (checkout) =>
          checkout.workspaceId === workspaceId &&
          (checkout.status === 'CREATED' || checkout.status === 'REDIRECTED') &&
          (checkout.expiresAt === null || Date.parse(checkout.expiresAt) > at.getTime()),
      )
    return found ? structuredClone(found) : null
  }

  async getCheckoutAttempt(id: string) {
    return structuredClone(this.checkouts.get(id) ?? null)
  }

  async saveCheckoutAttempt(attempt: CheckoutAttempt) {
    const existing = this.checkouts.get(attempt.id)
    if (existing && existing.workspaceId !== attempt.workspaceId)
      throw new Error('Cross-workspace checkout mutation rejected')
    this.checkouts.set(attempt.id, structuredClone(attempt))
  }

  async recordWebhook(event: PaymentWebhookEvent) {
    const existing = this.webhooks.get(event.providerEventId)
    if (existing) return structuredClone(existing)
    this.webhooks.set(event.providerEventId, structuredClone(event))
    return structuredClone(event)
  }

  async claimWebhook(providerEventId: string, at: Date, processingLeaseMs: number) {
    const event = this.webhooks.get(providerEventId)
    if (!event || event.status === 'PROCESSED') return null
    if (
      event.status === 'PROCESSING' &&
      event.processingStartedAt !== null &&
      at.getTime() - Date.parse(event.processingStartedAt) < processingLeaseMs
    )
      return null
    const next: PaymentWebhookEvent = {
      ...event,
      status: 'PROCESSING',
      attempts: event.attempts + 1,
      error: null,
      processingStartedAt: at.toISOString(),
      processedAt: null,
    }
    this.webhooks.set(providerEventId, next)
    return structuredClone(next)
  }

  async markWebhookProcessed(providerEventId: string, at: Date) {
    const event = this.webhooks.get(providerEventId)
    if (!event) return
    this.webhooks.set(providerEventId, {
      ...event,
      status: 'PROCESSED',
      processingStartedAt: event.processingStartedAt,
      processedAt: at.toISOString(),
      error: null,
    })
  }

  async markWebhookFailed(providerEventId: string, error: string, _at: Date) {
    const event = this.webhooks.get(providerEventId)
    if (!event) return
    this.webhooks.set(providerEventId, {
      ...event,
      status: 'FAILED',
      error,
      processingStartedAt: null,
      processedAt: null,
    })
  }

  async getPaymentByProviderId(providerPaymentId: string) {
    const value = this.payments.get(providerPaymentId)
    return value ? structuredClone(value) : null
  }

  async savePayment(payment: Payment) {
    const existing = this.payments.get(payment.providerPaymentId)
    if (
      existing &&
      (existing.id !== payment.id ||
        existing.workspaceId !== payment.workspaceId ||
        existing.subscriptionId !== payment.subscriptionId)
    )
      throw new Error('Payment identity mutation rejected')
    this.payments.set(payment.providerPaymentId, structuredClone(payment))
  }

  async getInvoiceByProviderId(providerInvoiceId: string) {
    const value = this.invoices.get(providerInvoiceId)
    return value ? structuredClone(value) : null
  }

  async saveInvoice(invoice: BillingInvoice) {
    const existing = this.invoices.get(invoice.providerInvoiceId)
    if (
      existing &&
      (existing.id !== invoice.id ||
        existing.workspaceId !== invoice.workspaceId ||
        existing.subscriptionId !== invoice.subscriptionId)
    )
      throw new Error('Invoice identity mutation rejected')
    this.invoices.set(invoice.providerInvoiceId, structuredClone(invoice))
  }

  async getPaymentAttemptByProviderId(providerAttemptId: string) {
    const value = this.attempts.get(providerAttemptId)
    return value ? structuredClone(value) : null
  }

  async savePaymentAttempt(attempt: PaymentAttempt) {
    const existing = this.attempts.get(attempt.providerAttemptId)
    if (
      existing &&
      (existing.id !== attempt.id ||
        existing.workspaceId !== attempt.workspaceId ||
        existing.invoiceId !== attempt.invoiceId)
    )
      throw new Error('Payment attempt identity mutation rejected')
    this.attempts.set(attempt.providerAttemptId, structuredClone(attempt))
  }

  async applyRefund(input: { refund: PaymentRefund; providerPaymentId: string }) {
    const existingRefund = this.refunds.get(input.refund.providerEventId)
    const payment = this.payments.get(input.providerPaymentId)
    if (!payment || payment.id !== input.refund.paymentId)
      throw new Error('Refund payment identity mismatch')
    if (existingRefund) return structuredClone(payment)
    if (payment.refundedMinor + input.refund.amountMinor > payment.amountMinor)
      throw new Error('Refund exceeds captured payment amount')
    this.refunds.set(input.refund.providerEventId, structuredClone(input.refund))
    const refundedMinor = payment.refundedMinor + input.refund.amountMinor
    const updated: Payment = {
      ...payment,
      refundedMinor,
      status: refundedPaymentStatus({ amountMinor: payment.amountMinor, refundedMinor }),
    }
    this.payments.set(payment.providerPaymentId, structuredClone(updated))
    return structuredClone(updated)
  }

}

export class SignedTestPaymentProvider implements PaymentProvider {
  readonly name = 'signed-test'
  readonly configured = true

  constructor(private readonly secret: string) {}

  async createCheckout(input: {
    attemptId: string
    workspaceId: string
    amountMinor: number
    currency: 'RUB'
    returnUrl: string
  }): Promise<ProviderCheckoutSession> {
    return {
      providerSessionId: `test_session_${input.attemptId}`,
      redirectUrl: `https://payments.aera.test/checkout/${encodeURIComponent(input.attemptId)}`,
      expiresAt: null,
    }
  }

  async verifyWebhook(request: PaymentWebhookRequest): Promise<VerifiedPaymentEvent> {
    const signature = request.headers['x-aera-test-signature']
    if (!signature) throw new PaymentWebhookInvalidError()
    const expected = createHmac('sha256', this.secret).update(request.rawBody).digest('hex')
    const a = Buffer.from(signature)
    const b = Buffer.from(expected)
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new PaymentWebhookInvalidError()
    const parsed: unknown = JSON.parse(request.rawBody)
    if (!isVerifiedEvent(parsed)) throw new PaymentWebhookInvalidError()
    return parsed
  }

  async scheduleCancellation(providerSubscriptionId: string): Promise<void> {
    if (!providerSubscriptionId) throw new PaymentConflictError('Provider subscription is missing')
  }

  async resumeSubscription(providerSubscriptionId: string): Promise<void> {
    if (!providerSubscriptionId) throw new PaymentConflictError('Provider subscription is missing')
  }

  sign(event: VerifiedPaymentEvent): PaymentWebhookRequest {
    const rawBody = JSON.stringify(event)
    return {
      rawBody,
      headers: {
        'x-aera-test-signature': createHmac('sha256', this.secret).update(rawBody).digest('hex'),
      },
    }
  }
}

function isVerifiedEvent(value: unknown): value is VerifiedPaymentEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const event = value as Record<string, unknown>
  return (
    typeof event['id'] === 'string' &&
    typeof event['type'] === 'string' &&
    typeof event['workspaceId'] === 'string' &&
    typeof event['occurredAt'] === 'string' &&
    [
      'checkout.succeeded',
      'invoice.paid',
      'invoice.payment_failed',
      'subscription.canceled',
      'refund.succeeded',
    ].includes(event['type'])
  )
}
