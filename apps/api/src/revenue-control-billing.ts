import { createHash } from 'node:crypto'
import { revenueControlCheckoutDto, type RevenueControlCheckoutDto, type RevenueControlCheckoutSessionDto } from '@aera/contracts/revenue-control'
import {
  BillingStoreError,
  type DrizzleBillingLifecycleStore,
  type DrizzleBillingStore,
} from '@aera/db'
import type { BillingPeriod, PlanCode } from '@aera/domain'
import type { CloudPaymentsClient, CloudPaymentsNotification } from './cloudpayments'
import type { TBankClient, TBankNotification } from './tbank'

export type RevenueControlBillingStore = Pick<
  DrizzleBillingStore,
  | 'createOrReuseCheckout'
  | 'attachProviderPayment'
  | 'findPaymentByProviderId'
  | 'journalWebhook'
  | 'markWebhookProcessed'
  | 'markWebhookFailed'
  | 'applyVerifiedProviderPayment'
>

export type RevenueControlBillingLifecycle = Pick<DrizzleBillingLifecycleStore, 'reconcilePeriodEnd'>
export type RevenueControlTBank = Pick<TBankClient, 'initPayment' | 'getPayment' | 'verifyNotification'>
export type RevenueControlCloudPayments = Pick<
  CloudPaymentsClient,
  'createOrder' | 'findPayment' | 'verifyNotification'
>

export class RevenueControlCheckoutUnavailableError extends Error {
  constructor() {
    super('Revenue Control checkout provider is unavailable for this workspace')
    this.name = 'RevenueControlCheckoutUnavailableError'
  }
}

export class RevenueControlWebhookError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RevenueControlWebhookError'
  }
}

function providerForWorkspace(baseCurrency: string): 'TBANK' | 'CLOUDPAYMENTS' {
  return baseCurrency.toUpperCase() === 'RUB' ? 'TBANK' : 'CLOUDPAYMENTS'
}

function description(planCode: PlanCode, period: BillingPeriod): string {
  return period === 'YEAR' ? `AERA ${planCode} · 12 мес.` : `AERA ${planCode}`
}

function sameTerminalState(
  notification: 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled',
  verified: 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled',
): boolean {
  if (notification === 'succeeded' || notification === 'canceled') return notification === verified
  return true
}

export class RevenueControlBillingService {
  constructor(
    private readonly store: RevenueControlBillingStore,
    private readonly lifecycle: RevenueControlBillingLifecycle,
    private readonly providers: {
      tbank?: RevenueControlTBank
      cloudPayments?: RevenueControlCloudPayments
    },
    private readonly now: () => Date = () => new Date(),
  ) {}

  checkoutForWorkspace(workspace: { baseCurrency: string }): RevenueControlCheckoutDto {
    const provider = providerForWorkspace(workspace.baseCurrency)
    if (provider === 'TBANK')
      return this.providers.tbank
        ? revenueControlCheckoutDto({ provider: 'TBANK', providerReady: true })
        : revenueControlCheckoutDto({ provider: 'NONE', providerReady: false })
    return this.providers.cloudPayments
      ? revenueControlCheckoutDto({ provider: 'CLOUDPAYMENTS', providerReady: true })
      : revenueControlCheckoutDto({ provider: 'NONE', providerReady: false })
  }

  async createCheckout(input: {
    workspaceId: string
    baseCurrency: string
    planCode: PlanCode
    integrationSlotQuantity: number
    billingPeriod: BillingPeriod
    idempotencyKey: string
  }): Promise<RevenueControlCheckoutSessionDto> {
    const provider = providerForWorkspace(input.baseCurrency)
    const currency = provider === 'TBANK' ? 'RUB' : 'USD'
    const client = provider === 'TBANK' ? this.providers.tbank : this.providers.cloudPayments
    if (!client) throw new RevenueControlCheckoutUnavailableError()

    const at = this.now()
    const selection = {
      workspaceId: input.workspaceId,
      planCode: input.planCode,
      integrationSlotQuantity: input.integrationSlotQuantity,
      aiRequestPackQuantity: 0,
      billingPeriod: input.billingPeriod,
      provider,
      currency,
      idempotencyKey: input.idempotencyKey,
      at,
    } as const

    let context
    try {
      context = await this.store.createOrReuseCheckout(selection)
    } catch (error) {
      if (!(error instanceof BillingStoreError) || error.code !== 'SUBSCRIPTION_ALREADY_PAID')
        throw error
      await this.lifecycle.reconcilePeriodEnd(input.workspaceId, at)
      context = await this.store.createOrReuseCheckout(selection)
    }

    const checkout = context.checkout
    if (
      checkout.status === 'PROVIDER_PENDING' &&
      checkout.providerConfirmationUrl &&
      checkout.providerCheckoutId
    ) {
      return {
        checkoutId: checkout.id,
        provider,
        amountMinor: checkout.amountMinor,
        currency,
        confirmationUrl: checkout.providerConfirmationUrl,
      }
    }
    if (checkout.status !== 'CREATED')
      throw new Error(`Checkout ${checkout.id} cannot create provider session from ${checkout.status}`)

    if (provider === 'TBANK') {
      const payment = await this.providers.tbank!.initPayment({
        amountMinor: checkout.amountMinor,
        orderId: checkout.id,
        description: description(context.planCode, context.billingPeriod),
      })
      if (
        payment.orderId !== checkout.id ||
        payment.amountMinor !== checkout.amountMinor ||
        payment.currency !== 'RUB' ||
        !payment.confirmationUrl
      )
        throw new Error('T-Bank payment does not match canonical checkout')
      await this.store.attachProviderPayment({
        checkoutId: checkout.id,
        providerPaymentId: payment.id,
        confirmationUrl: payment.confirmationUrl,
        at: this.now(),
      })
      return {
        checkoutId: checkout.id,
        provider: 'TBANK',
        amountMinor: checkout.amountMinor,
        currency: 'RUB',
        confirmationUrl: payment.confirmationUrl,
      }
    }

    const order = await this.providers.cloudPayments!.createOrder({
      amountMinor: checkout.amountMinor,
      invoiceId: checkout.id,
      accountId: checkout.workspaceId,
      description: description(context.planCode, context.billingPeriod),
      idempotencyKey: checkout.id,
    })
    if (
      order.invoiceId !== checkout.id ||
      order.accountId !== checkout.workspaceId ||
      order.amountMinor !== checkout.amountMinor ||
      order.currency !== 'USD'
    )
      throw new Error('CloudPayments order does not match canonical checkout')

    // For hosted CloudPayments checkout, InvoiceId is the stable AERA/provider settlement identity
    // across order creation and later transaction lookup. The provider TransactionId remains in the
    // signed webhook journal and is revalidated through /v2/payments/find before paid state changes.
    await this.store.attachProviderPayment({
      checkoutId: checkout.id,
      providerPaymentId: checkout.id,
      confirmationUrl: order.confirmationUrl,
      at: this.now(),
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
    if (!this.providers.tbank) throw new RevenueControlCheckoutUnavailableError()
    let payload: unknown
    try {
      payload = JSON.parse(rawBody)
    } catch {
      throw new RevenueControlWebhookError('Invalid T-Bank webhook JSON')
    }
    const notification: TBankNotification = this.providers.tbank.verifyNotification(payload)
    const payment = await this.store.findPaymentByProviderId('TBANK', notification.paymentId)
    if (!payment?.checkoutAttemptId)
      throw new RevenueControlWebhookError('T-Bank webhook references unknown payment')
    if (
      notification.orderId !== payment.checkoutAttemptId ||
      notification.amountMinor !== payment.amountMinor ||
      payment.currency !== 'RUB'
    )
      throw new RevenueControlWebhookError('T-Bank webhook does not match canonical payment')

    const at = this.now()
    const journal = await this.store.journalWebhook({
      provider: 'TBANK',
      providerEventId: notification.providerEventId,
      payloadHash: `sha256:${createHash('sha256').update(rawBody).digest('hex')}`,
      payload: payload as Readonly<Record<string, unknown>>,
      eventType: notification.providerStatus,
      occurredAt: at,
    })
    if (!journal.created && journal.event.status === 'PROCESSED') return { duplicate: true }

    try {
      const verified = await this.providers.tbank.getPayment(notification.paymentId)
      if (
        verified.id !== notification.paymentId ||
        verified.orderId !== payment.checkoutAttemptId ||
        verified.amountMinor !== payment.amountMinor ||
        verified.currency !== 'RUB' ||
        !sameTerminalState(notification.state, verified.state)
      )
        throw new RevenueControlWebhookError('T-Bank revalidated state does not match notification')
      await this.store.applyVerifiedProviderPayment(
        {
          provider: 'TBANK',
          providerPaymentId: notification.paymentId,
          providerState: verified.state,
          amountMinor: verified.amountMinor,
          currency: 'RUB',
          paid: verified.paid,
          paidAt: verified.state === 'succeeded' ? (verified.paidAt ?? at.toISOString()) : null,
          metadata: {
            checkout_attempt_id: payment.checkoutAttemptId,
            workspace_id: payment.workspaceId,
          },
        },
        at,
      )
      await this.store.markWebhookProcessed(journal.event.id, this.now())
      return { duplicate: !journal.created }
    } catch (error) {
      await this.store.markWebhookFailed(
        journal.event.id,
        error instanceof Error ? error.name : 'UNKNOWN',
        this.now(),
      )
      throw error
    }
  }

  async handleCloudPaymentsWebhook(input: {
    rawBody: string
    signature: string | null | undefined
  }): Promise<{ duplicate: boolean }> {
    if (!this.providers.cloudPayments) throw new RevenueControlCheckoutUnavailableError()
    const notification: CloudPaymentsNotification = this.providers.cloudPayments.verifyNotification(
      input.rawBody,
      input.signature,
    )
    const payment = await this.store.findPaymentByProviderId(
      'CLOUDPAYMENTS',
      notification.invoiceId,
    )
    if (!payment?.checkoutAttemptId)
      throw new RevenueControlWebhookError('CloudPayments webhook references unknown invoice')
    if (
      payment.checkoutAttemptId !== notification.invoiceId ||
      payment.workspaceId !== notification.accountId ||
      payment.amountMinor !== notification.amountMinor ||
      payment.currency !== 'USD'
    )
      throw new RevenueControlWebhookError('CloudPayments webhook does not match canonical payment')

    const at = this.now()
    const payload = Object.fromEntries(new URLSearchParams(input.rawBody).entries())
    const journal = await this.store.journalWebhook({
      provider: 'CLOUDPAYMENTS',
      providerEventId: notification.providerEventId,
      payloadHash: `sha256:${createHash('sha256').update(input.rawBody).digest('hex')}`,
      payload,
      eventType: notification.providerStatus,
      occurredAt: at,
    })
    if (!journal.created && journal.event.status === 'PROCESSED') return { duplicate: true }

    try {
      const verified = await this.providers.cloudPayments.findPayment(notification.invoiceId)
      if (
        verified.transactionId !== notification.transactionId ||
        verified.invoiceId !== notification.invoiceId ||
        verified.accountId !== notification.accountId ||
        verified.amountMinor !== payment.amountMinor ||
        verified.currency !== 'USD' ||
        !sameTerminalState(notification.state, verified.state)
      )
        throw new RevenueControlWebhookError(
          'CloudPayments revalidated transaction does not match notification',
        )
      await this.store.applyVerifiedProviderPayment(
        {
          provider: 'CLOUDPAYMENTS',
          providerPaymentId: notification.invoiceId,
          providerState: verified.state,
          amountMinor: verified.amountMinor,
          currency: 'USD',
          paid: verified.paid,
          paidAt: verified.state === 'succeeded' ? (verified.paidAt ?? at.toISOString()) : null,
          metadata: {
            checkout_attempt_id: payment.checkoutAttemptId,
            workspace_id: payment.workspaceId,
          },
        },
        at,
      )
      await this.store.markWebhookProcessed(journal.event.id, this.now())
      return { duplicate: !journal.created }
    } catch (error) {
      await this.store.markWebhookFailed(
        journal.event.id,
        error instanceof Error ? error.name : 'UNKNOWN',
        this.now(),
      )
      throw error
    }
  }
}
