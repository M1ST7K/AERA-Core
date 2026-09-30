export const PLAN_CODES = ['START', 'BUSINESS', 'PRO'] as const
export type PlanCode = (typeof PLAN_CODES)[number]

export const BILLING_PERIODS = ['MONTH', 'YEAR'] as const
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

export const CRM_ADDON_CODES = ['PLUS_1', 'PLUS_3', 'PLUS_5', 'UP_TO_10'] as const
export type CrmAddonCode = (typeof CRM_ADDON_CODES)[number]

export const CRM_ADDON_EXTRA_SLOTS = {
  PLUS_1: 1,
  PLUS_3: 3,
  PLUS_5: 5,
  UP_TO_10: 9,
} as const satisfies Record<CrmAddonCode, number>

export const SUBSCRIPTION_ITEM_TYPES = ['BASE_PLAN', 'CRM_SLOT'] as const
export type SubscriptionItemType = (typeof SUBSCRIPTION_ITEM_TYPES)[number]

export const INTEGRATION_SLOT_STATUSES = ['AVAILABLE', 'OCCUPIED', 'SUSPENDED'] as const
export type IntegrationSlotStatus = (typeof INTEGRATION_SLOT_STATUSES)[number]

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

export type CrmAddonPrice = {
  id: string
  code: CrmAddonCode
  extraSlots: number
  currency: 'RUB'
  amountMinor: number
  billingPeriod: BillingPeriod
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
  providerCustomerId: string | null
  providerSubscriptionId: string | null
  /** Last provider lifecycle/payment event that was allowed to mutate subscription state. */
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
  addonPriceId: string | null
  quantity: number
  createdAt: string
  updatedAt: string
}

export type IntegrationSlot = {
  id: string
  workspaceId: string
  subscriptionItemId: string | null
  status: IntegrationSlotStatus
  assignedIntegrationId: string | null
  createdAt: string
  updatedAt: string
}

export const CANONICAL_MONTHLY_PLAN_PRICES_RUB = {
  START: 299_000,
  BUSINESS: 699_000,
  PRO: 1_499_000,
} as const satisfies Record<PlanCode, number>

export const CANONICAL_ANNUAL_PLAN_PRICES_RUB = {
  START: 2_990_000,
  BUSINESS: 6_990_000,
  PRO: 14_990_000,
} as const satisfies Record<PlanCode, number>

export const CANONICAL_MONTHLY_CRM_ADDON_PRICES_RUB = {
  PLUS_1: 149_000,
  PLUS_3: 349_000,
  PLUS_5: 499_000,
  UP_TO_10: 799_000,
} as const satisfies Record<CrmAddonCode, number>

export function priceIsActive(
  price: Pick<PlanPrice, 'activeFrom' | 'activeUntil'>,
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
  if (active.length > 1)
    throw new Error(`Multiple active prices for plan ${planId} / ${period}`)
  return active[0] ?? null
}

export function activeCrmAddonPrice(
  prices: readonly CrmAddonPrice[],
  extraSlots: number,
  period: BillingPeriod,
  at: Date,
): CrmAddonPrice | null {
  const active = prices.filter(
    (price) =>
      price.extraSlots === extraSlots &&
      price.billingPeriod === period &&
      price.currency === 'RUB' &&
      priceIsActive(price, at),
  )
  if (active.length > 1)
    throw new Error(`Multiple active CRM add-on prices for ${extraSlots} slots / ${period}`)
  return active[0] ?? null
}

export function assertSubscriptionItemQuantity(type: SubscriptionItemType, quantity: number): void {
  if (!Number.isInteger(quantity) || quantity < 1)
    throw new Error('Subscription item quantity must be a positive integer')
  if (type === 'BASE_PLAN' && quantity !== 1)
    throw new Error('BASE_PLAN quantity must equal 1')
  if (type === 'CRM_SLOT' && quantity > 10)
    throw new Error('CRM_SLOT quantity cannot exceed 10 total integrations')
}

export function assertSubscriptionItemPricing(
  item: Pick<SubscriptionItem, 'type' | 'planPriceId' | 'addonPriceId' | 'quantity'>,
): void {
  assertSubscriptionItemQuantity(item.type, item.quantity)
  if (item.type === 'BASE_PLAN') {
    if (item.planPriceId === null || item.addonPriceId !== null)
      throw new Error('BASE_PLAN requires plan price and forbids CRM add-on price')
    return
  }
  if (item.planPriceId !== null)
    throw new Error('CRM_SLOT cannot reference a base plan price')
  if (item.quantity === 1 && item.addonPriceId !== null)
    throw new Error('Included CRM slot cannot reference an add-on price')
  if (item.quantity > 1 && item.addonPriceId === null)
    throw new Error('Paid CRM slots require an add-on price')
}

export function assertIntegrationSlotState(slot: IntegrationSlot): void {
  if (slot.status === 'OCCUPIED' && slot.assignedIntegrationId === null)
    throw new Error('OCCUPIED integration slot requires an integration')
  if (slot.status !== 'OCCUPIED' && slot.assignedIntegrationId !== null)
    throw new Error('Only OCCUPIED integration slots may reference an integration')
}
