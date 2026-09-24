import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  BillingWebhookInvalidError,
  type BillingProvider,
  type CheckoutKind,
  type CheckoutSession,
  type ProviderEvent,
  type ProviderWebhook,
} from './provider'

/**
 * Test/dev adapter. It never marks a purchase as paid by itself: a test completes checkout by
 * feeding a signed webhook. Production composition must not use this.
 */
export function createRecordingBillingProvider(secret: string): BillingProvider & {
  sessions: CheckoutSession[]
} {
  const sessions: CheckoutSession[] = []
  return {
    configured: true,
    sessions,
    async createCheckout(input) {
      const session: CheckoutSession = {
        id: `chk_${sessions.length + 1}`,
        workspaceId: input.workspaceId,
        url: `/billing/checkout/chk_${sessions.length + 1}`,
        quote: input.quote,
        request: input.request,
      }
      sessions.push(session)
      return session
    },
    async parseWebhook(webhook: ProviderWebhook) {
      const signature = webhook.headers['x-aera-billing-signature']
      if (!signature || !verify(secret, webhook.rawBody, signature))
        throw new BillingWebhookInvalidError()
      const parsed = JSON.parse(webhook.rawBody) as ProviderEvent
      return parsed
    },
  }
}

export function signBillingWebhook(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex')
}

export function recordingCheckoutCompleted(
  session: CheckoutSession,
  invoiceId: string,
): ProviderEvent {
  return {
    type: 'checkout.completed',
    id: `evt_${session.id}`,
    workspaceId: session.workspaceId,
    checkoutId: session.id,
    request: session.request,
    customerId: `cus_${session.workspaceId}`,
    subscriptionId:
      session.request.kind === 'ai_pack' || session.request.kind === 'setup'
        ? null
        : `sub_${session.workspaceId}`,
    invoice: {
      id: invoiceId,
      workspaceId: session.workspaceId,
      providerInvoiceId: `in_${invoiceId}`,
      amountMinor: session.quote.dueNowMinor,
      currency: 'RUB',
      status: 'paid',
      hostedUrl: null,
      createdAt: new Date().toISOString(),
    },
  }
}

function verify(secret: string, body: string, signature: string): boolean {
  const expected = Buffer.from(signBillingWebhook(secret, body), 'hex')
  const actual = Buffer.from(signature, 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export type { CheckoutKind }
