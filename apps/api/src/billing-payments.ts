import { createHash } from 'node:crypto'
import type { PlanCode } from '@aera/domain'
import type { DrizzleBillingStore } from '@aera/db'
import {
  parseYooKassaNotification,
  type YooKassaClient,
  type YooKassaPayment,
} from './yookassa'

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
  | 'journalWebhook'
  | 'markWebhookProcessed'
  | 'markWebhookFailed'
  | 'applyVerifiedProviderPayment'
>

export type BillingPaymentProvider = Pick<YooKassaClient, 'createPayment' | 'getPayment'>

function notificationState(event: ReturnType<typeof parseYooKassaNotification>['event']) {
  if (event === 'payment.succeeded') return 'succeeded' as const
  if (event === 'payment.canceled') return 'canceled' as const
  return 'waiting_for_capture' as const
}

export class BillingPaymentService {
  constructor(
    private readonly store: BillingPaymentStore,
    private readonly provider: BillingPaymentProvider,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async createCheckout(input: {
    workspaceId: string
    planCode: PlanCode
    integrationSlotQuantity: number
    idempotencyKey: string
  }): Promise<BillingCheckoutResult> {
    const context = await this.store.createOrReuseCheckout({ ...input, at: this.now() })
    const checkout = context.checkout

    if (
      checkout.status === 'PROVIDER_PENDING' &&
      checkout.providerCheckoutId &&
      checkout.providerConfirmationUrl
    ) {
      return {
        checkoutId: checkout.id,
        providerPaymentId: checkout.providerCheckoutId,
        confirmationUrl: checkout.providerConfirmationUrl,
        amountMinor: checkout.amountMinor,
        currency: 'RUB',
      }
    }

    if (checkout.status !== 'CREATED')
      throw new Error(`Checkout ${checkout.id} cannot create a provider payment from ${checkout.status}`)

    const providerPayment = await this.provider.createPayment({
      amountMinor: checkout.amountMinor,
      // Provider idempotency is server-owned and stable across retries of this checkout attempt.
      idempotencyKey: checkout.id,
      description: `AERA ${context.planCode}`,
      metadata: {
        checkout_attempt_id: checkout.id,
        workspace_id: checkout.workspaceId,
        plan_code: context.planCode,
      },
    })
    if (providerPayment.amountMinor !== checkout.amountMinor || providerPayment.currency !== 'RUB')
      throw new Error('YooKassa create-payment amount does not match canonical checkout amount')
    if (!providerPayment.confirmationUrl)
      throw new Error('YooKassa redirect payment did not return a confirmation URL')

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
    const parsedBody: unknown = JSON.parse(rawBody)
    const notification = parseYooKassaNotification(parsedBody)
    const occurredAt = this.now()
    const payloadHash = `sha256:${createHash('sha256').update(rawBody).digest('hex')}`
    const payload = parsedBody as Readonly<Record<string, unknown>>

    // Journal first. No provider lookup and no commercial mutation happens before this row exists.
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
      // YooKassa explicitly recommends checking the current object status. The notification body
      // is therefore only a trigger/identity source; this GET is the commercial source of truth.
      const verified = await this.provider.getPayment(notification.paymentId)
      await this.store.applyVerifiedProviderPayment(
        {
          providerPaymentId: verified.id,
          providerState: verified.status,
          amountMinor: verified.amountMinor,
          currency: verified.currency,
          paid: verified.paid,
          paidAt: verified.capturedAt,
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
