export const PLAN_CODES = ['START', 'BUSINESS', 'PRO'] as const
export type PlanCode = (typeof PLAN_CODES)[number]

export const BILLING_PERIODS = ['MONTH'] as const
export type BillingPeriod = (typeof BILLING_PERIODS)[number]

export const SUBSCRIPTION_STATUSES = [
  'NONE',
  'TRIALING',
  'ACTIVE',
  'PAST_DUE',
  'GRACE_PERIOD',
  'CANCELED',
  'EXPIRED',
] as const
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number]

export const SUBSCRIPTION_ITEM_TYPES = ['BASE_PLAN', 'CRM_SLOT'] as const
export type SubscriptionItemType = (typeof SUBSCRIPTION_ITEM_TYPES)[number]

export const CHECKOUT_ATTEMPT_STATUSES = [
  'CREATED',
  'PROVIDER_PENDING',
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
] as const
export type CheckoutAttemptStatus = (typeof CHECKOUT_ATTEMPT_STATUSES)[number]

export const PAYMENT_STATUSES = [
  'PENDING',
  'SUCCEEDED',
  'FAILED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
] as const
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number]

export const PAYMENT_ATTEMPT_STATUSES = ['PENDING', 'SUCCEEDED', 'FAILED'] as const
export type PaymentAttemptStatus = (typeof PAYMENT_ATTEMPT_STATUSES)[number]

export const PAYMENT_WEBHOOK_EVENT_STATUSES = ['RECEIVED', 'PROCESSED', 'FAILED'] as const
export type PaymentWebhookEventStatus = (typeof PAYMENT_WEBHOOK_EVENT_STATUSES)[number]

export const PAYMENT_PROVIDERS = ['YOOKASSA'] as const
export type PaymentProviderCode = (typeof PAYMENT_PROVIDERS)[number]

export type Plan = {
  id: string
  code: PlanCode
  name: string
  active: boolean
  createdAt: string
  updatedAt: string
}

export type PlanPrice = {
  id: string
  planId: string
  currency: 'RUB'
  amountMinor: number
  billingPeriod: BillingPeriod
  activeFrom: string
  activeUntil: string | null
  createdAt: string
}

/**
 * Versioned price for one paid integration-capacity unit. The canonical unit is exactly one
 * integration; quantity lives on SubscriptionItem/CheckoutAttempt. No public amount is seeded
 * until the commercial slot price is explicitly approved.
 */
export type IntegrationSlotPrice = {
  id: string
  currency: 'RUB'
  amountMinor: number
  billingPeriod: BillingPeriod
  unitSlots: 1
  activeFrom: string
  activeUntil: string | null
  createdAt: string
}

export type Subscription = {
  id: string
  workspaceId: string
  planId: string | null
  status: SubscriptionStatus
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  trialStart: string | null
  trialEnd: string | null
  cancelAtPeriodEnd: boolean
  canceledAt: string | null
  provider: PaymentProviderCode | null
  providerCustomerId: string | null
  providerSubscriptionId: string | null
  providerStateUpdatedAt: string | null
  createdAt: string
  updatedAt: string
}

export type SubscriptionItem = {
  id: string
  workspaceId: string
  subscriptionId: string
  type: SubscriptionItemType
  planPriceId: string | null
  integrationSlotPriceId: string | null
  quantity: number
  createdAt: string
  updatedAt: string
}

export type CheckoutAttempt = {
  id: string
  workspaceId: string
  subscriptionId: string | null
  provider: PaymentProviderCode
  idempotencyKey: string
  requestFingerprint: string
  status: CheckoutAttemptStatus
  planPriceId: string
  integrationSlotPriceId: string | null
  /** Number of paid integration units selected for this checkout; zero means base-plan only. */
  integrationSlotQuantity: number
  amountMinor: number
  currency: 'RUB'
  providerCheckoutId: string | null
  providerConfirmationUrl: string | null
  createdAt: string
  updatedAt: string
}

export type Payment = {
  id: string
  workspaceId: string
  subscriptionId: string
  checkoutAttemptId: string | null
  provider: PaymentProviderCode
  providerPaymentId: string
  status: PaymentStatus
  amountMinor: number
  currency: 'RUB'
  refundedAmountMinor: number
  paidAt: string | null
  createdAt: string
  updatedAt: string
}

export type PaymentAttempt = {
  id: string
  paymentId: string
  providerAttemptId: string
  status: PaymentAttemptStatus
  providerState: string
  occurredAt: string
  createdAt: string
}

export type PaymentWebhookEvent = {
  id: string
  provider: PaymentProviderCode
  providerEventId: string
  payloadHash: string
  /** Normalized provider event payload persisted for deterministic replay/audit. */
  payload: Readonly<Record<string, unknown>>
  status: PaymentWebhookEventStatus
  eventType: string
  occurredAt: string
  processedAt: string | null
  failureCode: string | null
  createdAt: string
  updatedAt: string
}

export const CANONICAL_MONTHLY_PLAN_PRICES_RUB = {
  START: 299_000,
  BUSINESS: 699_000,
  PRO: 1_499_000,
} as const satisfies Record<PlanCode, number>

export function priceIsActive(
  price: Pick<PlanPrice | IntegrationSlotPrice, 'activeFrom' | 'activeUntil'>,
  at: Date,
): boolean {
  const time = at.getTime()
  return (
    time >= Date.parse(price.activeFrom) &&
    (price.activeUntil === null || time < Date.parse(price.activeUntil))
  )
}

export function activePriceForPlan(
  prices: readonly PlanPrice[],
  planId: string,
  period: BillingPeriod,
  at: Date,
): PlanPrice | null {
  const active = prices.filter(
    (price) =>
      price.planId === planId &&
      price.billingPeriod === period &&
      price.currency === 'RUB' &&
      priceIsActive(price, at),
  )
  if (active.length > 1) throw new Error(`Multiple active prices for plan ${planId} / ${period}`)
  return active[0] ?? null
}

export function activeIntegrationSlotPrice(
  prices: readonly IntegrationSlotPrice[],
  period: BillingPeriod,
  at: Date,
): IntegrationSlotPrice | null {
  const active = prices.filter(
    (price) =>
      price.unitSlots === 1 &&
      price.billingPeriod === period &&
      price.currency === 'RUB' &&
      priceIsActive(price, at),
  )
  if (active.length > 1)
    throw new Error(`Multiple active integration-slot unit prices for ${period}`)
  return active[0] ?? null
}

export function assertSubscriptionItemPricing(
  item: Pick<SubscriptionItem, 'type' | 'planPriceId' | 'integrationSlotPriceId' | 'quantity'>,
): void {
  if (!Number.isInteger(item.quantity) || item.quantity < 1)
    throw new Error('Subscription item quantity must be a positive integer')

  if (item.type === 'BASE_PLAN') {
    if (item.quantity !== 1) throw new Error('BASE_PLAN quantity must equal 1')
    if (item.planPriceId === null || item.integrationSlotPriceId !== null)
      throw new Error('BASE_PLAN requires plan price and forbids integration-slot price')
    return
  }

  if (item.quantity > 10) throw new Error('CRM_SLOT quantity cannot exceed 10 integrations')
  if (item.planPriceId !== null || item.integrationSlotPriceId === null)
    throw new Error('CRM_SLOT requires integration-slot price and forbids base plan price')
}

export function assertCheckoutSlotSelection(
  checkout: Pick<CheckoutAttempt, 'integrationSlotPriceId' | 'integrationSlotQuantity'>,
): void {
  const quantity = checkout.integrationSlotQuantity
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 10)
    throw new Error('Checkout integration-slot quantity must be an integer between 0 and 10')
  if (quantity === 0 && checkout.integrationSlotPriceId !== null)
    throw new Error('Base-plan-only checkout must not reference an integration-slot price')
  if (quantity > 0 && checkout.integrationSlotPriceId === null)
    throw new Error('Checkout with paid integration slots requires an integration-slot price')
}

const SUBSCRIPTION_TRANSITIONS: Readonly<
  Record<SubscriptionStatus, readonly SubscriptionStatus[]>
> = {
  NONE: ['TRIALING', 'ACTIVE'],
  TRIALING: ['ACTIVE', 'EXPIRED'],
  ACTIVE: ['PAST_DUE', 'GRACE_PERIOD', 'CANCELED', 'EXPIRED'],
  PAST_DUE: ['ACTIVE', 'GRACE_PERIOD', 'CANCELED', 'EXPIRED'],
  GRACE_PERIOD: ['ACTIVE', 'CANCELED', 'EXPIRED'],
  CANCELED: ['ACTIVE'],
  EXPIRED: ['ACTIVE'],
}

export function subscriptionTransitionAllowed(
  from: SubscriptionStatus,
  to: SubscriptionStatus,
): boolean {
  return from === to || SUBSCRIPTION_TRANSITIONS[from].includes(to)
}

export function assertSubscriptionTransition(
  from: SubscriptionStatus,
  to: SubscriptionStatus,
): void {
  if (!subscriptionTransitionAllowed(from, to))
    throw new Error(`Invalid subscription transition ${from} -> ${to}`)
}

export function assertRefundBounds(amountMinor: number, refundedAmountMinor: number): void {
  if (!Number.isInteger(amountMinor) || amountMinor <= 0)
    throw new Error('Payment amount must be a positive integer')
  if (
    !Number.isInteger(refundedAmountMinor) ||
    refundedAmountMinor < 0 ||
    refundedAmountMinor > amountMinor
  )
    throw new Error('Refunded amount must be between zero and payment amount')
}
