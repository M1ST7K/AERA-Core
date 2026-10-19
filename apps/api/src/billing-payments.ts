import { createHash } from 'node:crypto'
import {
  BillingStoreError,
  type DrizzleBillingLifecycleStore,
  type DrizzleBillingStore,
} from '@aera/db'
import type { BillingPeriod, PlanCode } from '@aera/domain'
import { parseYooKassaNotification, type YooKassaClient, type YooKassaPayment } from './yookassa'

const LEGACY_PROVIDER = 'YOOKASSA' as const
const LEGACY_CURRENCY = 'RUB' as const

export type BillingCheckoutResult = {
  checkoutId: string
  providerPaymentId: string
  confirmationUrl: string
  amountMinor: number
  currency: 'RUB'
}

export type BillingPaymentStore = Pick<
  DrizzleBillingStore,
  | 'createOrReuseCheckout'
  | 'attachProviderPayment'
  | 'findPaymentByProviderId'
  | 'journalWebhook'
  | 'markWebhookProcessed'
  | 'markWebhookFailed'
  | 'applyVerifiedProviderPayment'
>

export type BillingCheckoutLifecycle = Pick<DrizzleBillingLifecycleStore, 'reconcilePeriodEnd'>

export type BillingPaymentProvider = Pick<YooKassaClient, 'createPayment' | 'getPayment'>

type CanonicalCheckoutContext = Awaited<ReturnType<BillingPaymentStore['createOrReuseCheckout']>>

export class BillingWebhookInputError extends Error {
  constructor() {
    super('Invalid YooKassa webhook payload')
    this.name = 'BillingWebhookInputError'
  }
}

export class BillingWebhookVerificationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BillingWebhookVerificationError'
  }
}

function notificationState(event: ReturnType<typeof parseYooKassaNotification>['event']) {
  if (event === 'payment.succeeded') return 'succeeded' as const
  if (event === 'payment.canceled') return 'canceled' as const
  return 'waiting_for_capture' as const
}

function assertNotificationMatchesProviderState(
  notification: ReturnType<typeof parseYooKassaNotification>,
  payment: YooKassaPayment,
): void {
  const expected = notificationState(notification.event)
  if (notification.event === 'payment.waiting_for_capture') {
    if (payment.status === 'pending')
      throw new BillingWebhookVerificationError(
        'YooKassa notification is ahead of the revalidated provider payment state',
      )
    return
  }
  if (payment.status !== expected)
    throw new BillingWebhookVerificationError(
      'YooKassa terminal notification does not match the revalidated provider payment state',
    )
  if (expected === 'succeeded' && (!payment.paid || !payment.capturedAt))
    throw new BillingWebhookVerificationError(
      'YooKassa succeeded payment is missing paid/captured confirmation',
    )
}

function assertProviderMetadata(
  payment: YooKassaPayment,
  expected: { checkoutId: string; workspaceId: string; planCode?: PlanCode },
): void {
  if (
    payment.metadata['checkout_attempt_id'] !== expected.checkoutId ||
    payment.metadata['workspace_id'] !== expected.workspaceId ||
    (expected.planCode !== undefined && payment.metadata['plan_code'] !== expected.planCode)
  )
    throw new Error('YooKassa payment metadata does not match the server checkout')
}

function assertConfirmationUrl(value: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('YooKassa confirmation URL must be absolute HTTPS')
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('YooKassa confirmation URL must be absolute HTTPS without credentials')
}

export class BillingPaymentService {
  constructor(
    private readonly store: BillingPaymentStore,
    private readonly provider: BillingPaymentProvider,
    private readonly now: () => Date = () => new Date(),
    private readonly lifecycle?: BillingCheckoutLifecycle,
  ) {}

  async createCheckout(input: {
    workspaceId: string
    planCode: PlanCode
    integrationSlotQuantity: number
    aiRequestPackQuantity?: number
    billingPeriod?: BillingPeriod
    idempotencyKey: string
  }): Promise<BillingCheckoutResult> {
    const at = this.now()
    const selection = {
      ...input,
      providerCode: LEGACY_PROVIDER,
      currency: LEGACY_CURRENCY,
      at,
    }
    let context: CanonicalCheckoutContext
    try {
      context = await this.store.createOrReuseCheckout(selection)
    } catch (error) {
      if (
        !(error instanceof BillingStoreError) ||
        error.code !== 'SUBSCRIPTION_ALREADY_PAID' ||
        !this.lifecycle
      )
        throw error
      await this.lifecycle.reconcilePeriodEnd(input.workspaceId, at)
      context = await this.store.createOrReuseCheckout(selection)
    }
    const checkout = context.checkout
    if (checkout.provider !== LEGACY_PROVIDER || checkout.currency !== LEGACY_CURRENCY)
      throw new Error('Legacy YooKassa service received a non-YooKassa/RUB checkout')

    if (
      checkout.status === 'PROVIDER_PENDING' &&
      checkout.providerCheckoutId &&
      checkout.providerConfirmationUrl
    ) {
      assertConfirmationUrl(checkout.providerConfirmationUrl)
      return {
        checkoutId: checkout.id,
        providerPaymentId: checkout.providerCheckoutId,
        confirmationUrl: checkout.providerConfirmationUrl,
        amountMinor: checkout.amountMinor,
        currency: LEGACY_CURRENCY,
      }
    }

    if (checkout.status !== 'CREATED')
      throw new Error(
        `Checkout ${checkout.id} cannot create a provider payment from ${checkout.status}`,
      )

    const metadata = {
      checkout_attempt_id: checkout.id,
      workspace_id: checkout.workspaceId,
      plan_code: context.planCode,
    }
    const providerPayment = await this.provider.createPayment({
      amountMinor: checkout.amountMinor,
      idempotencyKey: checkout.id,
      description:
        context.billingPeriod === 'YEAR'
          ? `AERA ${context.planCode} · 12 мес.`
          : `AERA ${context.planCode}`,
      metadata,
    })
    if (
      providerPayment.amountMinor !== checkout.amountMinor ||
      providerPayment.currency !== LEGACY_CURRENCY
    )
      throw new Error('YooKassa create-payment amount does not match canonical checkout amount')
    assertProviderMetadata(providerPayment, {
      checkoutId: checkout.id,
      workspaceId: checkout.workspaceId,
      planCode: context.planCode,
    })
    if (!providerPayment.confirmationUrl)
      throw new Error('YooKassa redirect payment did not return a confirmation URL')
    assertConfirmationUrl(providerPayment.confirmationUrl)

    await this.store.attachProviderPayment({
      checkoutId: checkout.id,
      providerPaymentId: providerPayment.id,
      confirmationUrl: providerPayment.confirmationUrl,
      at: this.now(),
    })

    return {
      checkoutId: checkout.id,
      providerPaymentId: providerPayment.id,
      confirmationUrl: providerPayment.confirmationUrl,
      amountMinor: checkout.amountMinor,
      currency: LEGACY_CURRENCY,
    }
  }

  async handleWebhook(rawBody: string): Promise<{
    duplicate: boolean
    providerPaymentId: string
    providerState: YooKassaPayment['status']
  }> {
    let parsedBody: unknown
    let notification: ReturnType<typeof parseYooKassaNotification>
    try {
      parsedBody = JSON.parse(rawBody)
      notification = parseYooKassaNotification(parsedBody)
    } catch {
      throw new BillingWebhookInputError()
    }

    const knownPayment = await this.store.findPaymentByProviderId(
      LEGACY_PROVIDER,
      notification.paymentId,
    )
    if (!knownPayment)
      throw new BillingWebhookVerificationError(
        'YooKassa webhook references an unknown provider payment',
      )

    const occurredAt = this.now()
    const payloadHash = `sha256:${createHash('sha256').update(rawBody).digest('hex')}`
    const payload = parsedBody as Readonly<Record<string, unknown>>
    const journal = await this.store.journalWebhook({
      providerCode: LEGACY_PROVIDER,
      providerEventId: notification.providerEventId,
      payloadHash,
      payload,
      eventType: notification.event,
      occurredAt,
    })
    if (!journal.created && journal.event.status === 'PROCESSED') {
      return {
        duplicate: true,
        providerPaymentId: notification.paymentId,
        providerState: notificationState(notification.event),
      }
    }

    try {
      const verified = await this.provider.getPayment(notification.paymentId)
      if (verified.id !== notification.paymentId)
        throw new BillingWebhookVerificationError(
          'YooKassa payment lookup returned a different payment id',
        )
      assertNotificationMatchesProviderState(notification, verified)
      await this.store.applyVerifiedProviderPayment(
        {
          providerCode: LEGACY_PROVIDER,
          providerPaymentId: verified.id,
          providerState: verified.status,
          amountMinor: verified.amountMinor,
          currency: verified.currency,
          paid: verified.paid,
          paidAt: verified.capturedAt,
          metadata: verified.metadata,
        },
        this.now(),
      )
      await this.store.markWebhookProcessed(journal.event.id, this.now())
      return {
        duplicate: !journal.created,
        providerPaymentId: verified.id,
        providerState: verified.status,
      }
    } catch (error) {
      const code = error instanceof Error ? error.name : 'UNKNOWN'
      await this.store.markWebhookFailed(journal.event.id, code, this.now())
      throw error
    }
  }
}
