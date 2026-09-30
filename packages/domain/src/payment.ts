import type { BillingPeriod, PlanCode } from './billing'

export const CHECKOUT_ATTEMPT_STATUSES = [
  'CREATED',
  'PROVIDER_PENDING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'EXPIRED',
] as const
export type CheckoutAttemptStatus = (typeof CHECKOUT_ATTEMPT_STATUSES)[number]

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

export const PAYMENT_ATTEMPT_STATUSES = [
  'PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
] as const
export type PaymentAttemptStatus = (typeof PAYMENT_ATTEMPT_STATUSES)[number]

export const WEBHOOK_EVENT_STATUSES = ['RECEIVED', 'PROCESSED', 'FAILED', 'IGNORED'] as const
export const SUBSCRIPTION_CHANGE_MODES = ['IMMEDIATE', 'NEXT_PERIOD'] as const
export type SubscriptionChangeMode = (typeof SUBSCRIPTION_CHANGE_MODES)[number]

export const SUBSCRIPTION_CHANGE_STATUSES = [
  'REQUESTED',
  'PROVIDER_ACCEPTED',
  'APPLIED',
  'FAILED',
  'CANCELED',
] as const
export type SubscriptionChangeStatus = (typeof SUBSCRIPTION_CHANGE_STATUSES)[number]

export type WebhookEventStatus = (typeof WEBHOOK_EVENT_STATUSES)[number]

export const CRM_EXTRA_SLOT_OPTIONS = [0, 1, 3, 5, 9] as const
export type CrmExtraSlotQuantity = (typeof CRM_EXTRA_SLOT_OPTIONS)[number]

export type CheckoutSelection = {
  planCode: PlanCode
  billingPeriod: BillingPeriod
  extraCrmSlots: CrmExtraSlotQuantity
}

export type CheckoutAttempt = {
  id: string
  workspaceId: string
  subscriptionId: string
  idempotencyKey: string
  requestFingerprint: string
  planId: string
  planPriceId: string
  crmAddonPriceId: string | null
  extraCrmSlots: CrmExtraSlotQuantity
  /** Active business integrations explicitly kept when checkout reduces CRM capacity. */
  keepIntegrationIds: string[]
  billingPeriod: BillingPeriod
  amountMinor: number
  currency: 'RUB'
  provider: string
  status: CheckoutAttemptStatus
  providerSessionId: string | null
  redirectUrl: string | null
  expiresAt: string | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
}

export type Payment = {
  id: string
  workspaceId: string
  subscriptionId: string
  checkoutAttemptId: string | null
  provider: string
  providerPaymentId: string
  providerInvoiceId: string | null
  amountMinor: number
  currency: 'RUB'
  status: PaymentStatus
  refundedAmountMinor: number
  documentUrl: string | null
  createdAt: string
  paidAt: string | null
  failedAt: string | null
  updatedAt: string
}

export type PaymentAttempt = {
  id: string
  workspaceId: string
  paymentId: string
  provider: string
  providerAttemptId: string
  status: PaymentAttemptStatus
  failureCode: string | null
  startedAt: string
  finishedAt: string | null
  createdAt: string
}

export type SubscriptionChangeRequest = {
  id: string
  workspaceId: string
  subscriptionId: string
  idempotencyKey: string
  requestFingerprint: string
  mode: SubscriptionChangeMode
  status: SubscriptionChangeStatus
  fromPlanPriceId: string
  fromAddonPriceId: string | null
  fromTotalCrmSlots: number
  targetPlanId: string
  targetPlanPriceId: string
  targetAddonPriceId: string | null
  targetExtraCrmSlots: CrmExtraSlotQuantity
  targetTotalCrmSlots: number
  keepIntegrationIds: string[]
  provider: string
  providerChangeId: string | null
  effectiveAt: string | null
  createdAt: string
  updatedAt: string
  appliedAt: string | null
}

export type PaymentWebhookEvent = {
  id: string
  provider: string
  providerEventId: string
  type: string
  payload: Record<string, unknown>
  receivedAt: string
  processedAt: string | null
  status: WebhookEventStatus
  error: string | null
  attempts: number
}
