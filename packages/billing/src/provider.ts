import { createHmac, timingSafeEqual } from 'node:crypto'
import type { BillingPeriod, PaymentStatus, SubscriptionChangeMode } from '@aera/domain'

export type ProviderCheckoutInput = {
  checkoutAttemptId: string
  workspaceId: string
  subscriptionId: string
  amountMinor: number
  currency: 'RUB'
  description: string
  successUrl: string
  cancelUrl: string
  metadata: {
    planId: string
    planPriceId: string
    crmAddonPriceId: string | null
    extraCrmSlots: number
    billingPeriod: BillingPeriod
  }
}

export type ProviderSubscriptionChangeInput = {
  changeRequestId: string
  providerSubscriptionId: string
  mode: SubscriptionChangeMode
  currentPeriodEnd: string | null
  target: {
    planId: string
    planPriceId: string
    crmAddonPriceId: string | null
    extraCrmSlots: number
    totalCrmSlots: number
  }
  keepIntegrationIds: string[]
}

export type ProviderSubscriptionChangeResult = {
  providerChangeId: string
  effectiveAt: string | null
}

export type ProviderCheckoutSession = {
  providerSessionId: string
  redirectUrl: string
  expiresAt: string | null
}

export type PaymentSucceededEvent = {
  type: 'payment.succeeded'
  providerEventId: string
  workspaceId: string
  checkoutAttemptId: string | null
  providerPaymentId: string
  providerAttemptId: string
  providerInvoiceId: string | null
  documentUrl: string | null
  amountMinor: number
  currency: 'RUB'
  providerCustomerId: string | null
  providerSubscriptionId: string | null
  periodStart: string
  periodEnd: string
  occurredAt: string
}

export type PaymentFailedEvent = {
  type: 'payment.failed'
  providerEventId: string
  workspaceId: string
  checkoutAttemptId: string | null
  providerPaymentId: string
  providerAttemptId: string
  amountMinor: number
  currency: 'RUB'
  failureCode: string | null
  occurredAt: string
}

export type SubscriptionConfigurationChangedEvent = {
  type: 'subscription.configuration_changed'
  providerEventId: string
  workspaceId: string
  changeRequestId: string
  providerSubscriptionId: string
  planId: string
  planPriceId: string
  crmAddonPriceId: string | null
  extraCrmSlots: number
  currentPeriodStart: string
  currentPeriodEnd: string
  occurredAt: string
}

export type SubscriptionStatusEvent = {
  type: 'subscription.status_changed'
  providerEventId: string
  workspaceId: string
  providerSubscriptionId: string
  status: 'ACTIVE' | 'PAST_DUE' | 'GRACE_PERIOD' | 'CANCELED' | 'EXPIRED'
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  occurredAt: string
}

export type PaymentRefundedEvent = {
  type: 'payment.refunded'
  providerEventId: string
  workspaceId: string
  providerPaymentId: string
  refundedAmountMinor: number
  status: Extract<PaymentStatus, 'REFUNDED' | 'PARTIALLY_REFUNDED'>
  documentUrl: string | null
  occurredAt: string
}

export type PaymentProviderEvent =
  | PaymentSucceededEvent
  | PaymentFailedEvent
  | SubscriptionConfigurationChangedEvent
  | SubscriptionStatusEvent
  | PaymentRefundedEvent

export type ProviderWebhookRequest = {
  headers: Record<string, string | undefined>
  rawBody: string
}

export interface PaymentProvider {
  readonly key: string
  readonly configured: boolean
  createCheckout(input: ProviderCheckoutInput): Promise<ProviderCheckoutSession>
  changeSubscription(
    input: ProviderSubscriptionChangeInput,
  ): Promise<ProviderSubscriptionChangeResult>
  scheduleCancellation(providerSubscriptionId: string): Promise<void>
  resumeSubscription(providerSubscriptionId: string): Promise<void>
  parseWebhook(request: ProviderWebhookRequest): Promise<PaymentProviderEvent>
}

export class PaymentProviderUnconfiguredError extends Error {
  readonly code = 'PAYMENT_PROVIDER_UNCONFIGURED'
  constructor() {
    super('Payment provider is not configured')
    this.name = 'PaymentProviderUnconfiguredError'
  }
}

export class PaymentWebhookInvalidError extends Error {
  readonly code = 'PAYMENT_WEBHOOK_INVALID'
  constructor() {
    super('Payment webhook signature or payload is invalid')
    this.name = 'PaymentWebhookInvalidError'
  }
}

export const unconfiguredPaymentProvider: PaymentProvider = {
  key: 'unconfigured',
  configured: false,
  createCheckout: async () => {
    throw new PaymentProviderUnconfiguredError()
  },
  changeSubscription: async () => {
    throw new PaymentProviderUnconfiguredError()
  },
  scheduleCancellation: async () => {
    throw new PaymentProviderUnconfiguredError()
  },
  resumeSubscription: async () => {
    throw new PaymentProviderUnconfiguredError()
  },
  parseWebhook: async () => {
    throw new PaymentWebhookInvalidError()
  },
}

function stringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function positiveMinorAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function nonNegativeMinorAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function timestampOrNull(value: unknown): value is string | null {
  return value === null || validTimestamp(value)
}

export function isPaymentProviderEvent(value: unknown): value is PaymentProviderEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const event = value as Record<string, unknown>
  if (
    typeof event['type'] !== 'string' ||
    typeof event['providerEventId'] !== 'string' ||
    typeof event['workspaceId'] !== 'string' ||
    !validTimestamp(event['occurredAt'])
  )
    return false

  if (event['type'] === 'payment.succeeded')
    return (
      stringOrNull(event['checkoutAttemptId']) &&
      typeof event['providerPaymentId'] === 'string' &&
      typeof event['providerAttemptId'] === 'string' &&
      stringOrNull(event['providerInvoiceId']) &&
      stringOrNull(event['documentUrl']) &&
      positiveMinorAmount(event['amountMinor']) &&
      event['currency'] === 'RUB' &&
      stringOrNull(event['providerCustomerId']) &&
      stringOrNull(event['providerSubscriptionId']) &&
      validTimestamp(event['periodStart']) &&
      validTimestamp(event['periodEnd'])
    )

  if (event['type'] === 'payment.failed')
    return (
      stringOrNull(event['checkoutAttemptId']) &&
      typeof event['providerPaymentId'] === 'string' &&
      typeof event['providerAttemptId'] === 'string' &&
      positiveMinorAmount(event['amountMinor']) &&
      event['currency'] === 'RUB' &&
      stringOrNull(event['failureCode'])
    )

  if (event['type'] === 'subscription.configuration_changed')
    return (
      typeof event['changeRequestId'] === 'string' &&
      typeof event['providerSubscriptionId'] === 'string' &&
      typeof event['planId'] === 'string' &&
      typeof event['planPriceId'] === 'string' &&
      stringOrNull(event['crmAddonPriceId']) &&
      typeof event['extraCrmSlots'] === 'number' &&
      Number.isInteger(event['extraCrmSlots']) &&
      [0, 1, 3, 5, 9].includes(event['extraCrmSlots']) &&
      validTimestamp(event['currentPeriodStart']) &&
      validTimestamp(event['currentPeriodEnd'])
    )

  if (event['type'] === 'subscription.status_changed')
    return (
      typeof event['providerSubscriptionId'] === 'string' &&
      typeof event['status'] === 'string' &&
      ['ACTIVE', 'PAST_DUE', 'GRACE_PERIOD', 'CANCELED', 'EXPIRED'].includes(
        event['status'],
      ) &&
      timestampOrNull(event['currentPeriodStart']) &&
      timestampOrNull(event['currentPeriodEnd'])
    )

  if (event['type'] === 'payment.refunded')
    return (
      typeof event['providerPaymentId'] === 'string' &&
      nonNegativeMinorAmount(event['refundedAmountMinor']) &&
      (event['status'] === 'REFUNDED' || event['status'] === 'PARTIALLY_REFUNDED') &&
      stringOrNull(event['documentUrl'])
    )

  return false
}

/**
 * Deterministic sandbox provider for contract/integration tests.
 * It never runs in production composition.
 */
export class TestPaymentProvider implements PaymentProvider {
  readonly key = 'test'
  readonly configured = true

  constructor(private readonly secret: string) {}

  async createCheckout(input: ProviderCheckoutInput): Promise<ProviderCheckoutSession> {
    return {
      providerSessionId: `test_session_${input.checkoutAttemptId}`,
      redirectUrl: `https://payments.aera.invalid/checkout/${encodeURIComponent(
        input.checkoutAttemptId,
      )}`,
      expiresAt: null,
    }
  }

  async changeSubscription(
    input: ProviderSubscriptionChangeInput,
  ): Promise<ProviderSubscriptionChangeResult> {
    return {
      providerChangeId: `test_change_${input.changeRequestId}`,
      effectiveAt: input.mode === 'NEXT_PERIOD' ? input.currentPeriodEnd : null,
    }
  }

  async scheduleCancellation(_providerSubscriptionId: string): Promise<void> {}

  async resumeSubscription(_providerSubscriptionId: string): Promise<void> {}

  async parseWebhook(request: ProviderWebhookRequest): Promise<PaymentProviderEvent> {
    const received = request.headers['x-aera-test-signature']
    if (!received) throw new PaymentWebhookInvalidError()
    const expected = this.signature(request.rawBody)
    const receivedBytes = Buffer.from(received, 'hex')
    const expectedBytes = Buffer.from(expected, 'hex')
    if (
      receivedBytes.length !== expectedBytes.length ||
      !timingSafeEqual(receivedBytes, expectedBytes)
    )
      throw new PaymentWebhookInvalidError()

    let parsed: unknown
    try {
      parsed = JSON.parse(request.rawBody)
    } catch {
      throw new PaymentWebhookInvalidError()
    }
    if (!isPaymentProviderEvent(parsed)) throw new PaymentWebhookInvalidError()
    return parsed
  }

  signedWebhook(event: PaymentProviderEvent): ProviderWebhookRequest {
    const rawBody = JSON.stringify(event)
    return {
      rawBody,
      headers: { 'x-aera-test-signature': this.signature(rawBody) },
    }
  }

  private signature(rawBody: string): string {
    return createHmac('sha256', this.secret).update(rawBody).digest('hex')
  }
}
