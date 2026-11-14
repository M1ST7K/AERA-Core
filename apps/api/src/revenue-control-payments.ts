import { createHash } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  RevenueControlCheckoutDto,
  RevenueControlCheckoutSessionDto,
} from '@aera/contracts/revenue-control'
import {
  BillingStoreError,
  payments,
  registrationTrialEndsAtForWorkspace,
  type AeraDatabase,
  type DrizzleBillingLifecycleStore,
  type DrizzleBillingStore,
} from '@aera/db'
import {
  addonsWithinPlan,
  AI_PACK_UNITS,
  AI_REQUEST_PACK_SIZE,
  isAddonQuantity,
  isBillingPeriod,
  PLAN_CODES,
  workspaceRoleHasPermission,
  type BillingPeriod,
  type Payment,
  type PlanCode,
  type ValueEventKind,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { and, eq } from 'drizzle-orm'
import type { Context, Hono } from 'hono'
import {
  CloudPaymentsApiError,
  type CloudPaymentsClient,
  type CloudPaymentsNotification,
} from './cloudpayments'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { ProdamusApiError, type ProdamusClient, type ProdamusNotification } from './prodamus'
import { TBankApiError, type TBankClient, type TBankNotification } from './tbank'

export type RevenueControlPaymentStore = Pick<
  DrizzleBillingStore,
  | 'createOrReuseCheckout'
  | 'createOrReuseAddonCheckout'
  | 'attachProviderPayment'
  | 'failCheckout'
  | 'findOpenCheckout'
  | 'releaseAbandonedCheckout'
  | 'findPaymentByProviderId'
  | 'journalWebhook'
  | 'markWebhookProcessed'
  | 'markWebhookFailed'
  | 'applyVerifiedProviderPayment'
>

export type RevenueControlPaymentLifecycle = Pick<
  DrizzleBillingLifecycleStore,
  'reconcilePeriodEnd'
>

type CheckoutProvider = 'TBANK' | 'CLOUDPAYMENTS' | 'PRODAMUS'

/** T-Bank statuses of a payment the customer has not paid yet; Cancel on them charges nothing. */
const UNPAID_TBANK_STATUSES = new Set(['NEW', 'FORM_SHOWED'])

export class RevenueControlCheckoutUnavailableError extends Error {
  constructor(readonly currency: string) {
    super(`Revenue Control checkout is unavailable for ${currency}`)
    this.name = 'RevenueControlCheckoutUnavailableError'
  }
}

export class TrialChargeForbiddenError extends Error {
  constructor() {
    super('Capture is forbidden while the registration trial is active')
    this.name = 'TrialChargeForbiddenError'
  }
}

export class RevenueControlWebhookError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RevenueControlWebhookError'
  }
}

export type RevenueControlValueEvent = {
  workspaceId: string
  kind: Extract<ValueEventKind, 'CHECKOUT_STARTED' | 'PAYMENT_SUCCEEDED' | 'PAYMENT_FAILED'>
  targetType: string
  targetId: string
  at: Date
  details?: Record<string, string | number | boolean | null>
}

export type RevenueControlPaymentServiceOptions = {
  store: RevenueControlPaymentStore
  db: AeraDatabase
  tbank?: TBankClient
  cloudPayments?: CloudPaymentsClient
  prodamus?: ProdamusClient
  lifecycle?: RevenueControlPaymentLifecycle
  now?: () => Date
  onValueEvent?: (event: RevenueControlValueEvent) => Promise<void>
}

/**
 * PaymentProvider composition for new checkout. T-Bank Init uses customer-present
 * `OperationInitiatorType: 0` and CloudPayments `orders/create` without a subscription/recurring
 * token. Recurring is fail-closed until a production API flow is confirmed. Historical YooKassa
 * stays on BillingPaymentService and never sets checkout.ready.
 */
export class RevenueControlPaymentService {
  private readonly now: () => Date

  constructor(private readonly options: RevenueControlPaymentServiceOptions) {
    this.now = options.now ?? (() => new Date())
  }

  private async registrationTrialEndsAt(workspaceId: string): Promise<string | null> {
    if (typeof this.options.db.select !== 'function') return null
    return registrationTrialEndsAtForWorkspace(this.options.db, workspaceId)
  }

  checkoutAuthority(baseCurrency: string): RevenueControlCheckoutDto {
    if (baseCurrency === 'RUB')
      return this.options.tbank
        ? {
            provider: 'TBANK',
            ready: true,
            currency: 'RUB',
            ...(this.options.tbank.testMode ? { testMode: true } : {}),
          }
        : { provider: 'NONE', ready: false, currency: 'RUB' }
    if (baseCurrency === 'USD') {
      // Cards issued outside Russia go through Prodamus; CloudPayments stays only as a fallback.
      if (this.options.prodamus) return { provider: 'PRODAMUS', ready: true, currency: 'USD' }
      return {
        provider: this.options.cloudPayments ? 'CLOUDPAYMENTS' : 'NONE',
        ready: !!this.options.cloudPayments,
        currency: 'USD',
      }
    }
    return { provider: 'NONE', ready: false }
  }

  async createCheckout(input: {
    workspaceId: string
    baseCurrency: string
    planCode: PlanCode
    integrationSlotQuantity: number
    /** Monthly packs of AI_REQUEST_PACK_SIZE requests, billed with the plan. */
    aiRequestPackQuantity?: number
    /** Credits in each pack (AERA 2.0: 500, 2 000 or 5 000). */
    aiPackUnit?: number
    billingPeriod: BillingPeriod
    idempotencyKey: string
    /** Receipt recipient (54-FZ). Required only when the T-Bank terminal sends receipts. */
    customerEmail?: string
  }): Promise<RevenueControlCheckoutSessionDto> {
    const authority = this.checkoutAuthority(input.baseCurrency)
    if (!authority.ready || authority.provider === 'NONE' || authority.provider === 'YOOKASSA')
      throw new RevenueControlCheckoutUnavailableError(input.baseCurrency)
    if (
      authority.provider === 'TBANK' ||
      authority.provider === 'CLOUDPAYMENTS' ||
      authority.provider === 'PRODAMUS'
    ) {
      const trialEndsAt = await this.registrationTrialEndsAt(input.workspaceId)
      if (trialEndsAt && Date.parse(trialEndsAt) > this.now().getTime())
        throw new TrialChargeForbiddenError()
    }

    const at = this.now()
    const selection = {
      workspaceId: input.workspaceId,
      planCode: input.planCode,
      integrationSlotQuantity: input.integrationSlotQuantity,
      aiRequestPackQuantity: input.aiRequestPackQuantity ?? 0,
      ...(input.aiPackUnit === undefined ? {} : { aiPackUnit: input.aiPackUnit }),
      billingPeriod: input.billingPeriod,
      provider: authority.provider,
      currency: input.baseCurrency as 'RUB' | 'USD',
      idempotencyKey: input.idempotencyKey,
      at,
    } as const

    let context: Awaited<ReturnType<RevenueControlPaymentStore['createOrReuseCheckout']>>
    const create = () =>
      this.replacingAbandonedCheckout(input.workspaceId, () =>
        this.options.store.createOrReuseCheckout(selection),
      )
    try {
      context = await create()
    } catch (error) {
      if (
        !(error instanceof BillingStoreError) ||
        error.code !== 'SUBSCRIPTION_ALREADY_PAID' ||
        !this.options.lifecycle
      )
        throw error
      await this.options.lifecycle.reconcilePeriodEnd(input.workspaceId, at)
      context = await create()
    }

    const checkout = context.checkout
    const addons = [
      checkout.integrationSlotQuantity > 0 ? `+${checkout.integrationSlotQuantity} CRM` : null,
      checkout.aiRequestPackQuantity > 0
        ? `+${checkout.aiRequestPackQuantity * (context.aiPackUnit ?? AI_REQUEST_PACK_SIZE)} AI`
        : null,
    ].filter(Boolean)
    const description = [
      `AERA ${input.planCode}`,
      ...addons,
      input.billingPeriod === 'YEAR' ? '· 12 months' : null,
    ]
      .filter(Boolean)
      .join(' ')

    return this.startProviderPayment(
      {
        workspaceId: input.workspaceId,
        baseCurrency: input.baseCurrency,
        customerEmail: input.customerEmail,
      },
      { ...authority, provider: authority.provider },
      checkout,
      description,
    )
  }

  /**
   * Adds extra CRMs or AI packs to an already paid period. The customer pays only for the days left
   * in that period, and the period end does not move.
   */
  async createAddonCheckout(input: {
    workspaceId: string
    baseCurrency: string
    integrationSlotQuantity: number
    aiRequestPackQuantity: number
    aiPackUnit?: number
    idempotencyKey: string
    customerEmail?: string
  }): Promise<RevenueControlCheckoutSessionDto> {
    const authority = this.checkoutAuthority(input.baseCurrency)
    if (!authority.ready || authority.provider === 'NONE' || authority.provider === 'YOOKASSA')
      throw new RevenueControlCheckoutUnavailableError(input.baseCurrency)
    const provider = authority.provider
    const context = await this.replacingAbandonedCheckout(input.workspaceId, () =>
      this.options.store.createOrReuseAddonCheckout({
        workspaceId: input.workspaceId,
        integrationSlotQuantity: input.integrationSlotQuantity,
        aiRequestPackQuantity: input.aiRequestPackQuantity,
        ...(input.aiPackUnit === undefined ? {} : { aiPackUnit: input.aiPackUnit }),
        provider,
        currency: input.baseCurrency as 'RUB' | 'USD',
        idempotencyKey: input.idempotencyKey,
        at: this.now(),
      }),
    )
    const checkout = context.checkout
    const until = context.subscription.currentPeriodEnd?.slice(0, 10) ?? ''
    const description = [
      `AERA ${context.planCode} add-on`,
      checkout.integrationSlotQuantity > 0 ? `+${checkout.integrationSlotQuantity} CRM` : null,
      checkout.aiRequestPackQuantity > 0
        ? `+${checkout.aiRequestPackQuantity * (context.aiPackUnit ?? AI_REQUEST_PACK_SIZE)} AI`
        : null,
      until ? `until ${until}` : null,
    ]
      .filter(Boolean)
      .join(' ')
    return this.startProviderPayment(
      {
        workspaceId: input.workspaceId,
        baseCurrency: input.baseCurrency,
        customerEmail: input.customerEmail,
      },
      { ...authority, provider: authority.provider },
      checkout,
      description,
    )
  }

  /**
   * A customer who left a T-Bank page unpaid and then chose another purchase should not wait for
   * the bank to expire it. The unpaid payment is canceled at T-Bank and the new checkout starts.
   * Anything the bank reports as paid or in progress keeps the old checkout and the 409.
   */
  private async replacingAbandonedCheckout<T>(
    workspaceId: string,
    create: () => Promise<T>,
  ): Promise<T> {
    try {
      return await create()
    } catch (error) {
      if (!(error instanceof BillingStoreError) || error.code !== 'CHECKOUT_ALREADY_OPEN')
        throw error
      if (!(await this.releaseAbandonedCheckout(workspaceId))) throw error
      return create()
    }
  }

  private async releaseAbandonedCheckout(workspaceId: string): Promise<boolean> {
    const provider = this.options.tbank
    const open = await this.options.store.findOpenCheckout(workspaceId)
    if (
      !provider ||
      !open ||
      open.provider !== 'TBANK' ||
      open.status !== 'PROVIDER_PENDING' ||
      !open.providerCheckoutId
    )
      return false
    try {
      const current = await provider.getPayment(open.providerCheckoutId)
      if (current.state !== 'canceled') {
        if (!UNPAID_TBANK_STATUSES.has(current.providerStatus)) return false
        const canceled = await provider.cancelUnpaidPayment(open.providerCheckoutId)
        if (canceled.state !== 'canceled') return false
      }
    } catch (error) {
      console.error(
        `[payments] could not release unpaid checkout ${open.id}:`,
        error instanceof Error ? error.message : error,
      )
      return false
    }
    await this.options.store.releaseAbandonedCheckout({ checkoutId: open.id, at: this.now() })
    return true
  }

  private async startProviderPayment(
    input: { workspaceId: string; baseCurrency: string; customerEmail?: string | undefined },
    authority: RevenueControlCheckoutDto & { provider: CheckoutProvider },
    checkout: Awaited<ReturnType<RevenueControlPaymentStore['createOrReuseCheckout']>>['checkout'],
    description: string,
  ): Promise<RevenueControlCheckoutSessionDto> {
    if (
      checkout.status === 'PROVIDER_PENDING' &&
      checkout.providerCheckoutId &&
      checkout.providerConfirmationUrl
    ) {
      return {
        checkoutId: checkout.id,
        provider: authority.provider,
        amountMinor: checkout.amountMinor,
        currency: input.baseCurrency as 'RUB' | 'USD',
        confirmationUrl: checkout.providerConfirmationUrl,
      }
    }
    if (checkout.status === 'FAILED' || checkout.status === 'CANCELED')
      throw new BillingStoreError('CHECKOUT_FAILED')
    if (checkout.status !== 'CREATED')
      throw new Error(
        `Checkout ${checkout.id} cannot start provider payment from ${checkout.status}`,
      )
    try {
      return await this.initProviderPayment(input, authority, checkout, description)
    } catch (error) {
      // A payment the provider never created must not keep the workspace locked out of paying.
      await this.options.store.failCheckout({ checkoutId: checkout.id, at: this.now() })
      console.error(
        `[payments] ${authority.provider} could not start checkout ${checkout.id}:`,
        error instanceof TBankApiError
          ? `${error.code} ${error.message}`
          : error instanceof Error
            ? error.message
            : error,
      )
      throw error
    }
  }

  private async initProviderPayment(
    input: { workspaceId: string; baseCurrency: string; customerEmail?: string | undefined },
    authority: RevenueControlCheckoutDto & { provider: CheckoutProvider },
    checkout: Awaited<ReturnType<RevenueControlPaymentStore['createOrReuseCheckout']>>['checkout'],
    description: string,
  ): Promise<RevenueControlCheckoutSessionDto> {
    if (authority.provider === 'TBANK') {
      const provider = this.options.tbank
      if (!provider) throw new RevenueControlCheckoutUnavailableError('RUB')
      const payment = await provider.initPayment({
        amountMinor: checkout.amountMinor,
        orderId: checkout.id,
        description,
        ...(provider.sendsReceipts && input.customerEmail
          ? { receipt: { email: input.customerEmail, itemName: description } }
          : {}),
      })
      if (
        payment.orderId !== checkout.id ||
        payment.amountMinor !== checkout.amountMinor ||
        payment.currency !== 'RUB' ||
        !payment.confirmationUrl
      )
        throw new Error('T-Bank checkout does not match canonical server checkout')
      await this.options.store.attachProviderPayment({
        checkoutId: checkout.id,
        providerPaymentId: payment.id,
        confirmationUrl: payment.confirmationUrl,
        at: this.now(),
      })
      await this.emitValueEvent({
        workspaceId: input.workspaceId,
        kind: 'CHECKOUT_STARTED',
        targetType: 'checkout',
        targetId: checkout.id,
        at: this.now(),
        details: { currency: 'RUB', amountMinor: checkout.amountMinor },
      })
      return {
        checkoutId: checkout.id,
        provider: 'TBANK',
        amountMinor: checkout.amountMinor,
        currency: 'RUB',
        confirmationUrl: payment.confirmationUrl,
      }
    }

    if (authority.provider === 'PRODAMUS') {
      const prodamus = this.options.prodamus
      if (!prodamus) throw new RevenueControlCheckoutUnavailableError('USD')
      const currency = input.baseCurrency === 'RUB' ? 'RUB' : 'USD'
      const link = await prodamus.createPaymentLink({
        checkoutId: checkout.id,
        amountMinor: checkout.amountMinor,
        currency,
        description,
        customerEmail: input.customerEmail,
      })
      if (
        link.checkoutId !== checkout.id ||
        link.amountMinor !== checkout.amountMinor ||
        link.currency !== currency
      )
        throw new Error('Prodamus link does not match canonical server checkout')
      // Prodamus assigns its order id only when the customer pays; until then the local payment is
      // keyed by our checkout id, which Prodamus echoes back as `order_num`.
      await this.options.store.attachProviderPayment({
        checkoutId: checkout.id,
        providerPaymentId: checkout.id,
        confirmationUrl: link.confirmationUrl,
        at: this.now(),
      })
      await this.emitValueEvent({
        workspaceId: input.workspaceId,
        kind: 'CHECKOUT_STARTED',
        targetType: 'checkout',
        targetId: checkout.id,
        at: this.now(),
        details: { currency, amountMinor: checkout.amountMinor },
      })
      return {
        checkoutId: checkout.id,
        provider: 'PRODAMUS',
        amountMinor: checkout.amountMinor,
        currency,
        confirmationUrl: link.confirmationUrl,
      }
    }

    const provider = this.options.cloudPayments
    if (!provider) throw new RevenueControlCheckoutUnavailableError('USD')
    const order = await provider.createOrder({
      amountMinor: checkout.amountMinor,
      invoiceId: checkout.id,
      accountId: checkout.workspaceId,
      description,
      idempotencyKey: checkout.id,
    })
    if (
      order.invoiceId !== checkout.id ||
      order.accountId !== checkout.workspaceId ||
      order.amountMinor !== checkout.amountMinor ||
      order.currency !== 'USD'
    )
      throw new Error('CloudPayments order does not match canonical server checkout')
    await this.options.store.attachProviderPayment({
      checkoutId: checkout.id,
      providerPaymentId: order.orderId,
      confirmationUrl: order.confirmationUrl,
      at: this.now(),
    })
    await this.emitValueEvent({
      workspaceId: input.workspaceId,
      kind: 'CHECKOUT_STARTED',
      targetType: 'checkout',
      targetId: checkout.id,
      at: this.now(),
      details: { currency: 'USD', amountMinor: checkout.amountMinor },
    })
    return {
      checkoutId: checkout.id,
      provider: 'CLOUDPAYMENTS',
      amountMinor: checkout.amountMinor,
      currency: 'USD',
      confirmationUrl: order.confirmationUrl,
    }
  }

  async handleTBankWebhook(rawBody: string): Promise<{ duplicate: boolean }> {
    const provider = this.options.tbank
    if (!provider) throw new RevenueControlCheckoutUnavailableError('RUB')
    let raw: unknown
    try {
      raw = JSON.parse(rawBody)
    } catch {
      throw new RevenueControlWebhookError('Invalid T-Bank webhook JSON')
    }
    let notification: ReturnType<TBankClient['verifyNotification']>
    try {
      notification = provider.verifyNotification(raw)
    } catch {
      throw new RevenueControlWebhookError('Invalid T-Bank webhook signature or payload')
    }
    const local = await this.options.store.findPaymentByProviderId('TBANK', notification.paymentId)
    this.assertTBankNotification(local, notification)

    const at = this.now()
    const journal = await this.options.store.journalWebhook({
      provider: 'TBANK',
      providerEventId: notification.providerEventId,
      payloadHash: `sha256:${createHash('sha256').update(rawBody).digest('hex')}`,
      payload: raw as Readonly<Record<string, unknown>>,
      eventType: notification.providerStatus,
      occurredAt: at,
    })
    if (!journal.created && journal.event.status === 'PROCESSED') return { duplicate: true }

    try {
      const verified = await provider.getPayment(notification.paymentId)
      if (
        verified.id !== notification.paymentId ||
        verified.orderId !== local!.checkoutAttemptId ||
        verified.amountMinor !== local!.amountMinor ||
        verified.currency !== local!.currency
      )
        throw new RevenueControlWebhookError('T-Bank provider state does not match local payment')
      this.assertTerminalState(notification.state, verified.state, 'T-Bank')
      const verifiedAt = this.now()
      await this.options.store.applyVerifiedProviderPayment(
        {
          provider: 'TBANK',
          providerPaymentId: local!.providerPaymentId,
          providerState: verified.state,
          amountMinor: verified.amountMinor,
          currency: 'RUB',
          paid: verified.paid,
          paidAt:
            verified.state === 'succeeded' ? (verified.paidAt ?? verifiedAt.toISOString()) : null,
          metadata: {
            checkout_attempt_id: local!.checkoutAttemptId,
            workspace_id: local!.workspaceId,
          },
        },
        verifiedAt,
      )
      await this.emitPaymentValueEvent(local!, verified.state, verified.paid, verifiedAt)
      await this.options.store.markWebhookProcessed(journal.event.id, this.now())
      return { duplicate: !journal.created }
    } catch (error) {
      await this.options.store.markWebhookFailed(
        journal.event.id,
        error instanceof Error ? error.name : 'UNKNOWN',
        this.now(),
      )
      throw error
    }
  }

  async handleCloudPaymentsWebhook(
    rawBody: string,
    contentHmac: string | null | undefined,
  ): Promise<{ duplicate: boolean }> {
    const provider = this.options.cloudPayments
    if (!provider) throw new RevenueControlCheckoutUnavailableError('USD')
    // Content-HMAC signs the exact URL-encoded POST body. X-Content-HMAC signs its decoded form and
    // is intentionally not accepted here to avoid ambiguity between differently encoded bodies.
    const notification = provider.verifyNotification(rawBody, contentHmac)
    const local = await this.findPaymentByCheckout('CLOUDPAYMENTS', notification.invoiceId)
    this.assertCloudPaymentsNotification(local, notification)

    const at = this.now()
    const payload = Object.fromEntries(new URLSearchParams(rawBody))
    const journal = await this.options.store.journalWebhook({
      provider: 'CLOUDPAYMENTS',
      providerEventId: notification.providerEventId,
      payloadHash: `sha256:${createHash('sha256').update(rawBody).digest('hex')}`,
      payload,
      eventType: notification.providerStatus,
      occurredAt: at,
    })
    if (!journal.created && journal.event.status === 'PROCESSED') return { duplicate: true }

    try {
      const verified = await provider.findPayment(notification.invoiceId)
      if (
        verified.invoiceId !== local!.checkoutAttemptId ||
        verified.accountId !== local!.workspaceId ||
        verified.amountMinor !== local!.amountMinor ||
        verified.currency !== local!.currency
      )
        throw new RevenueControlWebhookError(
          'CloudPayments provider state does not match local payment',
        )
      this.assertTerminalState(notification.state, verified.state, 'CloudPayments')
      const verifiedAt = this.now()
      await this.options.store.applyVerifiedProviderPayment(
        {
          provider: 'CLOUDPAYMENTS',
          // Local payment identity is the hosted order ID. The actual transaction ID remains in the
          // durable webhook payload and is independently revalidated before this mutation.
          providerPaymentId: local!.providerPaymentId,
          providerState: verified.state,
          amountMinor: verified.amountMinor,
          currency: 'USD',
          paid: verified.paid,
          paidAt:
            verified.state === 'succeeded' ? (verified.paidAt ?? verifiedAt.toISOString()) : null,
          metadata: {
            checkout_attempt_id: local!.checkoutAttemptId,
            workspace_id: local!.workspaceId,
            provider_transaction_id: verified.transactionId,
          },
        },
        verifiedAt,
      )
      await this.emitPaymentValueEvent(local!, verified.state, verified.paid, verifiedAt)
      await this.options.store.markWebhookProcessed(journal.event.id, this.now())
      return { duplicate: !journal.created }
    } catch (error) {
      await this.options.store.markWebhookFailed(
        journal.event.id,
        error instanceof Error ? error.name : 'UNKNOWN',
        this.now(),
      )
      throw error
    }
  }

  /**
   * Prodamus has no API to re-read an order, so the HMAC-signed notification is the authority. It
   * must name our checkout, our exact amount and currency, and arrive once per order status.
   */
  async handleProdamusWebhook(
    rawBody: string,
    signature: string | null | undefined,
  ): Promise<{ duplicate: boolean }> {
    const provider = this.options.prodamus
    if (!provider) throw new RevenueControlCheckoutUnavailableError('USD')
    let notification: ProdamusNotification
    try {
      notification = provider.verifyNotification(rawBody, signature)
    } catch {
      throw new RevenueControlWebhookError('Invalid Prodamus webhook signature or payload')
    }
    const local = await this.findPaymentByCheckout('PRODAMUS', notification.checkoutId)
    this.assertProdamusNotification(local, notification)

    const at = this.now()
    const journal = await this.options.store.journalWebhook({
      provider: 'PRODAMUS',
      providerEventId: notification.providerEventId,
      payloadHash: `sha256:${createHash('sha256').update(rawBody).digest('hex')}`,
      payload: Object.fromEntries(new URLSearchParams(rawBody)),
      eventType: notification.providerStatus,
      occurredAt: at,
    })
    if (!journal.created && journal.event.status === 'PROCESSED') return { duplicate: true }

    try {
      const verifiedAt = this.now()
      await this.options.store.applyVerifiedProviderPayment(
        {
          provider: 'PRODAMUS',
          providerPaymentId: local!.providerPaymentId,
          providerState: notification.state,
          amountMinor: notification.amountMinor,
          currency: local!.currency as 'RUB' | 'USD',
          paid: notification.paid,
          paidAt:
            notification.state === 'succeeded'
              ? (notification.paidAt ?? verifiedAt.toISOString())
              : null,
          metadata: {
            checkout_attempt_id: local!.checkoutAttemptId,
            workspace_id: local!.workspaceId,
            provider_order_id: notification.prodamusOrderId,
          },
        },
        verifiedAt,
      )
      await this.emitPaymentValueEvent(local!, notification.state, notification.paid, verifiedAt)
      await this.options.store.markWebhookProcessed(journal.event.id, this.now())
      return { duplicate: !journal.created }
    } catch (error) {
      await this.options.store.markWebhookFailed(
        journal.event.id,
        error instanceof Error ? error.name : 'UNKNOWN',
        this.now(),
      )
      throw error
    }
  }

  private async findPaymentByCheckout(
    provider: 'CLOUDPAYMENTS' | 'PRODAMUS',
    checkoutAttemptId: string,
  ): Promise<Payment | undefined> {
    const [row] = await this.options.db
      .select()
      .from(payments)
      .where(
        and(eq(payments.provider, provider), eq(payments.checkoutAttemptId, checkoutAttemptId)),
      )
      .limit(1)
    if (!row) return undefined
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
      paidAt: row.paidAt ? new Date(row.paidAt).toISOString() : null,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    }
  }

  private assertTBankNotification(
    local: Payment | undefined,
    notification: TBankNotification,
  ): void {
    if (
      !local ||
      local.provider !== 'TBANK' ||
      !local.checkoutAttemptId ||
      local.checkoutAttemptId !== notification.orderId ||
      local.amountMinor !== notification.amountMinor ||
      local.currency !== 'RUB'
    )
      throw new RevenueControlWebhookError('Unknown or mismatched T-Bank payment')
  }

  private assertCloudPaymentsNotification(
    local: Payment | undefined,
    notification: CloudPaymentsNotification,
  ): void {
    if (
      !local ||
      local.provider !== 'CLOUDPAYMENTS' ||
      !local.checkoutAttemptId ||
      local.checkoutAttemptId !== notification.invoiceId ||
      local.workspaceId !== notification.accountId ||
      local.amountMinor !== notification.amountMinor ||
      local.currency !== 'USD'
    )
      throw new RevenueControlWebhookError('Unknown or mismatched CloudPayments payment')
  }

  private assertProdamusNotification(
    local: Payment | undefined,
    notification: ProdamusNotification,
  ): void {
    if (
      !local ||
      local.provider !== 'PRODAMUS' ||
      !local.checkoutAttemptId ||
      local.checkoutAttemptId !== notification.checkoutId ||
      local.amountMinor !== notification.amountMinor ||
      (notification.currency !== null && notification.currency !== local.currency)
    )
      throw new RevenueControlWebhookError('Unknown or mismatched Prodamus payment')
  }

  private async emitPaymentValueEvent(
    local: Payment,
    state: 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled',
    paid: boolean,
    at: Date,
  ): Promise<void> {
    const kind =
      state === 'succeeded' && paid
        ? 'PAYMENT_SUCCEEDED'
        : state === 'canceled'
          ? 'PAYMENT_FAILED'
          : null
    if (!kind) return
    await this.emitValueEvent({
      workspaceId: local.workspaceId,
      kind,
      targetType: 'payment',
      targetId: local.checkoutAttemptId ?? local.id,
      at,
      details: { amountMinor: local.amountMinor, currency: local.currency, paid },
    })
  }

  private async emitValueEvent(event: RevenueControlValueEvent): Promise<void> {
    try {
      await this.options.onValueEvent?.(event)
    } catch (error) {
      console.error(
        '[value-event] payment funnel record failed:',
        error instanceof Error ? error.message : error,
      )
    }
  }

  private assertTerminalState(
    notification: 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled',
    verified: 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled',
    provider: string,
  ): void {
    if ((notification === 'succeeded' || notification === 'canceled') && notification !== verified)
      throw new RevenueControlWebhookError(
        `${provider} terminal notification does not match revalidated state`,
      )
  }
}

export type RevenueControlPaymentRouteDeps = {
  auth: AuthService
  store: TenantStore
  payments?: RevenueControlPaymentService
}

function paymentError(error: unknown): never {
  if (error instanceof TrialChargeForbiddenError)
    throw new HttpError(409, 'TRIAL_CHARGE_FORBIDDEN', 'errors.billing.trialChargeForbidden')
  if (error instanceof RevenueControlCheckoutUnavailableError)
    throw new HttpError(503, 'BILLING_PROVIDER_UNAVAILABLE', 'errors.billing.unavailable')
  if (error instanceof RevenueControlWebhookError)
    throw new HttpError(400, 'INVALID_PAYMENT_WEBHOOK', 'errors.billing.webhook')
  if (error instanceof BillingStoreError) {
    if (
      error.code === 'PLAN_PRICE_UNAVAILABLE' ||
      error.code === 'SLOT_PRICE_UNAVAILABLE' ||
      error.code === 'AI_PACK_PRICE_UNAVAILABLE' ||
      error.code === 'CHECKOUT_IDEMPOTENCY_CONFLICT' ||
      error.code === 'CHECKOUT_ALREADY_OPEN' ||
      error.code === 'SUBSCRIPTION_ALREADY_PAID' ||
      error.code === 'SUBSCRIPTION_NOT_ACTIVE' ||
      error.code === 'ADDON_PRICE_CHANGED' ||
      error.code === 'CHECKOUT_FAILED'
    )
      throw new HttpError(409, error.code, `errors.billing.${error.code}`)
  }
  if (
    error instanceof TBankApiError ||
    error instanceof CloudPaymentsApiError ||
    error instanceof ProdamusApiError
  )
    throw new HttpError(502, 'PAYMENT_PROVIDER_ERROR', 'errors.billing.provider')
  throw error
}

export function registerRevenueControlPaymentRoutes(
  app: Hono<Env>,
  deps: RevenueControlPaymentRouteDeps,
): void {
  const requireBillingManager = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (candidate) => candidate.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'billing.manage'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return workspace
  }

  app.post('/workspaces/:workspaceId/revenue-control/checkout', async (c) => {
    const workspace = await requireBillingManager(c)
    if (!deps.payments)
      throw new HttpError(503, 'BILLING_PROVIDER_UNAVAILABLE', 'errors.billing.unavailable')
    const body = await jsonObject(c)
    const planCode = body['planCode']
    const billingPeriod = body['billingPeriod'] ?? 'MONTH'
    const integrationSlotQuantity = body['integrationSlotQuantity'] ?? 0
    const aiRequestPackQuantity = body['aiRequestPackQuantity'] ?? 0
    const aiPackUnit = packUnitField(body)
    if (typeof planCode !== 'string' || !PLAN_CODES.includes(planCode as PlanCode))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { planCode: 'INVALID' })
    if (!isBillingPeriod(billingPeriod))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        billingPeriod: 'INVALID',
      })
    if (!isAddonQuantity(integrationSlotQuantity))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        integrationSlotQuantity: 'OUT_OF_RANGE',
      })
    if (!isAddonQuantity(aiRequestPackQuantity))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        aiRequestPackQuantity: 'OUT_OF_RANGE',
      })
    if (
      !addonsWithinPlan(planCode as PlanCode, {
        crm: integrationSlotQuantity,
        aiRequestPacks: aiRequestPackQuantity,
      })
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        addons: 'ABOVE_PLAN_LIMIT',
      })
    const idempotencyKey = c.req.header('x-aera-idempotency-key')?.trim()
    if (!idempotencyKey || idempotencyKey.length > 128)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        idempotencyKey: 'REQUIRED',
      })
    const customerEmail = (await deps.auth.store.getUser(c.get('userId')))?.email
    try {
      return c.json<RevenueControlCheckoutSessionDto>(
        await deps.payments.createCheckout({
          workspaceId: workspace.id,
          baseCurrency: workspace.baseCurrency,
          planCode: planCode as PlanCode,
          integrationSlotQuantity,
          aiRequestPackQuantity,
          ...(aiPackUnit === undefined ? {} : { aiPackUnit }),
          billingPeriod,
          idempotencyKey,
          ...(customerEmail ? { customerEmail } : {}),
        }),
        201,
      )
    } catch (error) {
      paymentError(error)
    }
  })

  app.post('/workspaces/:workspaceId/revenue-control/addon-checkout', async (c) => {
    const workspace = await requireBillingManager(c)
    if (!deps.payments)
      throw new HttpError(503, 'BILLING_PROVIDER_UNAVAILABLE', 'errors.billing.unavailable')
    const body = await jsonObject(c)
    const integrationSlotQuantity = body['integrationSlotQuantity'] ?? 0
    const aiRequestPackQuantity = body['aiRequestPackQuantity'] ?? 0
    const aiPackUnit = packUnitField(body)
    if (
      !isAddonQuantity(integrationSlotQuantity) ||
      !isAddonQuantity(aiRequestPackQuantity) ||
      integrationSlotQuantity + aiRequestPackQuantity === 0
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        addons: 'OUT_OF_RANGE',
      })
    const idempotencyKey = c.req.header('x-aera-idempotency-key')?.trim()
    if (!idempotencyKey || idempotencyKey.length > 128)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        idempotencyKey: 'REQUIRED',
      })
    const customerEmail = (await deps.auth.store.getUser(c.get('userId')))?.email
    try {
      return c.json<RevenueControlCheckoutSessionDto>(
        await deps.payments.createAddonCheckout({
          workspaceId: workspace.id,
          baseCurrency: workspace.baseCurrency,
          integrationSlotQuantity,
          aiRequestPackQuantity,
          ...(aiPackUnit === undefined ? {} : { aiPackUnit }),
          idempotencyKey,
          ...(customerEmail ? { customerEmail } : {}),
        }),
        201,
      )
    } catch (error) {
      if (error instanceof Error && /exceed what plan/.test(error.message))
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          addons: 'ABOVE_PLAN_LIMIT',
        })
      paymentError(error)
    }
  })

  app.post('/billing/tbank/webhook', async (c) => {
    if (!deps.payments)
      throw new HttpError(503, 'BILLING_PROVIDER_UNAVAILABLE', 'errors.billing.unavailable')
    const rawBody = await c.req.text()
    if (!rawBody || rawBody.length > 256 * 1024)
      throw new HttpError(400, 'INVALID_PAYMENT_WEBHOOK', 'errors.billing.webhook')
    try {
      await deps.payments.handleTBankWebhook(rawBody)
      return c.text('OK', 200)
    } catch (error) {
      paymentError(error)
    }
  })

  app.post('/billing/cloudpayments/webhook', async (c) => {
    if (!deps.payments)
      throw new HttpError(503, 'BILLING_PROVIDER_UNAVAILABLE', 'errors.billing.unavailable')
    const rawBody = await c.req.text()
    if (!rawBody || rawBody.length > 256 * 1024)
      throw new HttpError(400, 'INVALID_PAYMENT_WEBHOOK', 'errors.billing.webhook')
    try {
      await deps.payments.handleCloudPaymentsWebhook(rawBody, c.req.header('content-hmac'))
      return c.json({ code: 0 }, 200)
    } catch (error) {
      paymentError(error)
    }
  })

  app.post('/billing/prodamus/webhook', async (c) => {
    if (!deps.payments)
      throw new HttpError(503, 'BILLING_PROVIDER_UNAVAILABLE', 'errors.billing.unavailable')
    const rawBody = await c.req.text()
    if (!rawBody || rawBody.length > 256 * 1024)
      throw new HttpError(400, 'INVALID_PAYMENT_WEBHOOK', 'errors.billing.webhook')
    try {
      await deps.payments.handleProdamusWebhook(rawBody, c.req.header('sign'))
      return c.text('success', 200)
    } catch (error) {
      paymentError(error)
    }
  })
}

/** Optional pack size from a checkout body; only sizes some price list sells are accepted. */
function packUnitField(body: Record<string, unknown>): number | undefined {
  const raw = body['aiPackUnit']
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !(AI_PACK_UNITS as readonly number[]).includes(raw))
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { aiPackUnit: 'INVALID' })
  return raw
}
