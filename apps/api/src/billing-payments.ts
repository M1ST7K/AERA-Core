import { createHash } from 'node:crypto'
import {
  BillingStoreError,
  type DrizzleBillingLifecycleStore,
  type DrizzleBillingStore,
} from '@aera/db'
import type { BillingPeriod, PlanCode } from '@aera/domain'
import { parseYooKassaNotification, type YooKassaClient, type YooKassaPayment } from './yookassa'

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

  // A waiting_for_capture notification may arrive late, after the provider has already moved to
  // a terminal state. That is safe because the authenticated GET is newer commercial truth.
  if (notification.event === 'payment.waiting_for_capture') {
    if (payment.status === 'pending')
      throw new BillingWebhookVerificationError(
        'YooKassa notification is ahead of the revalidated provider payment state',
      )
    return
  }

  // succeeded/canceled are final YooKassa states. Never mark those semantic events processed
  // unless the authenticated GET confirms the same terminal transition; otherwise a forged early
  // webhook could poison the durable replay key and suppress the real provider notification.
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
    const selection = { ...input, at }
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

      // The current YooKassa integration is one-time per paid period. A stale ACTIVE-like row
      // after currentPeriodEnd must be terminalized before a manual renewal checkout can exist.
      // A live paid period remains ACTIVE-like and the identical retry below still fails closed.
      await this.lifecycle.reconcilePeriodEnd(input.workspaceId, at)
      context = await this.store.createOrReuseCheckout(selection)
    }
    const checkout = context.checkout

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
        currency: 'RUB',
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
      // Provider idempotency is server-owned and stable across retries of this checkout attempt.
      idempotencyKey: checkout.id,
      description:
        context.billingPeriod === 'YEAR'
          ? `AERA ${context.planCode} · 12 мес.`
          : `AERA ${context.planCode}`,
      metadata,
    })
    if (providerPayment.amountMinor !== checkout.amountMinor || providerPayment.currency !== 'RUB')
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

    // Even if a create response already says succeeded, paid state is not applied here. The
    // durable application path is a journaled event/reconciliation followed by provider GET.
    return {
      checkoutId: checkout.id,
      providerPaymentId: providerPayment.id,
      confirmationUrl: providerPayment.confirmationUrl,
      amountMinor: checkout.amountMinor,
      currency: 'RUB',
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

    // Only provider payment ids already attached to a server-created AERA checkout may enter the
    // durable journal or trigger an outbound provider GET. A legitimate notification that races
    // the local attach receives non-success and is retried by YooKassa instead of creating junk.
    const knownPayment = await this.store.findPaymentByProviderId(notification.paymentId)
    if (!knownPayment)
      throw new BillingWebhookVerificationError(
        'YooKassa webhook references an unknown provider payment',
      )

    const occurredAt = this.now()
    const payloadHash = `sha256:${createHash('sha256').update(rawBody).digest('hex')}`
    const payload = parsedBody as Readonly<Record<string, unknown>>

    // Journal first. The first raw payload is immutable audit evidence. Replays with the same
    // semantic provider event never replace it; commercial truth is always re-fetched below.
    const journal = await this.store.journalWebhook({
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
      // The notification body is only a trigger/identity source. The authenticated provider GET
      // below is the commercial source of truth and must return the exact object we requested.
      const verified = await this.provider.getPayment(notification.paymentId)
      if (verified.id !== notification.paymentId)
        throw new BillingWebhookVerificationError(
          'YooKassa payment lookup returned a different payment id',
        )
      assertNotificationMatchesProviderState(notification, verified)
      await this.store.applyVerifiedProviderPayment(
        {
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
