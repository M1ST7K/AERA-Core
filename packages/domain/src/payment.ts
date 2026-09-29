import type { PlanCode } from './billing'

export const CHECKOUT_ATTEMPT_STATUSES = [
  'CREATED',
  'REDIRECTED',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'EXPIRED',
] as const
export type CheckoutAttemptStatus = (typeof CHECKOUT_ATTEMPT_STATUSES)[number]

export type CheckoutAttempt = {
  id: string
  workspaceId: string
  actorUserId: string
  planId: string
  planCode: PlanCode
  planPriceId: string
  amountMinor: number
  currency: 'RUB'
  status: CheckoutAttemptStatus
  providerSessionId: string | null
  redirectUrl: string | null
  createdAt: string
  expiresAt: string | null
  completedAt: string | null
  failureCode: string | null
}

export const WEBHOOK_EVENT_STATUSES = ['RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED'] as const
export type WebhookEventStatus = (typeof WEBHOOK_EVENT_STATUSES)[number]

export type PaymentWebhookEvent = {
  id: string
  workspaceId: string
  provider: string
  providerEventId: string
  type: string
  payload: Record<string, unknown>
  receivedAt: string
  processingStartedAt: string | null
  processedAt: string | null
  status: WebhookEventStatus
  error: string | null
  attempts: number
}

export const PAYMENT_STATUSES = [
  'PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
] as const
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number]

export type Payment = {
  id: string
  workspaceId: string
  subscriptionId: string
  checkoutAttemptId: string | null
  providerPaymentId: string
  amountMinor: number
  refundedMinor: number
  currency: 'RUB'
  status: PaymentStatus
  createdAt: string
  paidAt: string | null
  failedAt: string | null
}

export type PaymentRefund = {
  id: string
  workspaceId: string
  paymentId: string
  providerEventId: string
  amountMinor: number
  occurredAt: string
  createdAt: string
}

export const INVOICE_STATUSES = ['OPEN', 'PAID', 'VOID', 'UNCOLLECTIBLE'] as const
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number]

export type BillingInvoice = {
  id: string
  workspaceId: string
  subscriptionId: string
  providerInvoiceId: string
  amountMinor: number
  currency: 'RUB'
  status: InvoiceStatus
  periodStart: string | null
  periodEnd: string | null
  createdAt: string
  paidAt: string | null
}

export const PAYMENT_ATTEMPT_STATUSES = [
  'PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
] as const
export type PaymentAttemptStatus = (typeof PAYMENT_ATTEMPT_STATUSES)[number]

export type PaymentAttempt = {
  id: string
  workspaceId: string
  invoiceId: string
  providerAttemptId: string
  status: PaymentAttemptStatus
  startedAt: string
  finishedAt: string | null
  failureCode: string | null
}

export function refundedPaymentStatus(
  payment: Pick<Payment, 'amountMinor' | 'refundedMinor'>,
): PaymentStatus {
  if (payment.refundedMinor <= 0) return 'SUCCEEDED'
  if (payment.refundedMinor >= payment.amountMinor) return 'REFUNDED'
  return 'PARTIALLY_REFUNDED'
}
