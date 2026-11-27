import type { AiAllowanceBucket } from './free-access'

export const PLAN_CODES = ['START', 'BUSINESS', 'PRO'] as const
export type PlanCode = (typeof PLAN_CODES)[number]

export const BILLING_PERIODS = ['MONTH', 'YEAR'] as const
export type BillingPeriod = (typeof BILLING_PERIODS)[number]

export const BILLING_CURRENCIES = ['RUB', 'USD'] as const
export type BillingCurrency = (typeof BILLING_CURRENCIES)[number]

/** Catalog currencies that exist as names only. They must not enable live checkout. */
export const INACTIVE_CATALOG_CURRENCIES = ['GBP', 'EUR', 'AED'] as const
export type InactiveCatalogCurrency = (typeof INACTIVE_CATALOG_CURRENCIES)[number]

export const CATALOG_CURRENCY_STATUS = {
  RUB: 'live',
  USD: 'live',
  GBP: 'inactive',
  EUR: 'inactive',
  AED: 'inactive',
} as const

/** Paying for a year at once takes this share off the 12 monthly prices. */
export const YEARLY_DISCOUNT = 0.1

export function isBillingPeriod(value: unknown): value is BillingPeriod {
  return BILLING_PERIODS.includes(value as BillingPeriod)
}

export function isBillingCurrency(value: unknown): value is BillingCurrency {
  return BILLING_CURRENCIES.includes(value as BillingCurrency)
}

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

export const SUBSCRIPTION_ITEM_TYPES = ['BASE_PLAN', 'CRM_SLOT', 'AI_REQUEST_PACK'] as const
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

/**
 * Opaque persistence/composition code. Concrete payment-provider names are intentionally absent
 * from generic domain; connector/adaptor packages and public contracts own those literals.
 */
export type PaymentProviderCode = string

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
  /** Which price list the row belongs to; terms (credits, sources, seats) follow it. */
  catalogVersion?: CatalogVersion
  currency: BillingCurrency
  amountMinor: number
  billingPeriod: BillingPeriod
  activeFrom: string
  activeUntil: string | null
  createdAt: string
}

/**
 * Versioned price for one paid integration-capacity unit. The canonical unit is exactly one
 * integration; quantity lives on SubscriptionItem/CheckoutAttempt. Currency support does not seed
 * an unapproved USD add-on price.
 */
export type IntegrationSlotPrice = {
  id: string
  currency: BillingCurrency
  amountMinor: number
  billingPeriod: BillingPeriod
  unitSlots: 1
  activeFrom: string
  activeUntil: string | null
  createdAt: string
}

/** Historical versioned AI pack price. New Revenue Control checkout does not sell this add-on. */
export type AiRequestPackPrice = {
  id: string
  currency: BillingCurrency
  amountMinor: number
  billingPeriod: BillingPeriod
  unitRequests: typeof AI_REQUEST_PACK_SIZE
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
  aiRequestPackPriceId: string | null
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
  aiRequestPackPriceId: string | null
  /** Historical number of extra AI request packs selected for this checkout. */
  aiRequestPackQuantity: number
  amountMinor: number
  currency: BillingCurrency
  providerCheckoutId: string | null
  providerConfirmationUrl: string | null
  /**
   * SUBSCRIPTION pays a plan period with its add-ons. ADDON adds extra CRMs or AI packs to an
   * already paid period; its quantities are the increase, not the new total. Omitted = SUBSCRIPTION.
   */
  kind?: CheckoutKind
  /** ADDON only: the end of the paid period the add-ons were priced for. */
  addonPeriodEnd?: string | null
  createdAt: string
  updatedAt: string
}

export type CheckoutKind = 'SUBSCRIPTION' | 'ADDON'

/**
 * Price of add-ons bought in the middle of a paid period: the full period price times the share
 * of the period that is still left, rounded up to whole roubles/dollars so we never undercharge by
 * a fraction. Nothing is charged for days that already passed.
 */
export function proratedAddonMinor(input: {
  fullPeriodMinor: number
  periodStart: Date
  periodEnd: Date
  at: Date
}): number {
  const total = input.periodEnd.getTime() - input.periodStart.getTime()
  const left = input.periodEnd.getTime() - input.at.getTime()
  if (total <= 0 || left <= 0 || input.fullPeriodMinor <= 0) return 0
  const share = Math.min(1, left / total)
  return Math.ceil((input.fullPeriodMinor * share) / 100) * 100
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
  currency: BillingCurrency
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

export const CANONICAL_MONTHLY_PLAN_PRICES_USD = {
  START: 4_900,
  BUSINESS: 11_900,
  PRO: 24_900,
} as const satisfies Record<PlanCode, number>

function yearlyFromMonthly(monthly: number): number {
  return Math.round(monthly * 12 * (1 - YEARLY_DISCOUNT))
}

export const CANONICAL_YEARLY_PLAN_PRICES_RUB = {
  START: yearlyFromMonthly(CANONICAL_MONTHLY_PLAN_PRICES_RUB.START),
  BUSINESS: yearlyFromMonthly(CANONICAL_MONTHLY_PLAN_PRICES_RUB.BUSINESS),
  PRO: yearlyFromMonthly(CANONICAL_MONTHLY_PLAN_PRICES_RUB.PRO),
} as const satisfies Record<PlanCode, number>

export const CANONICAL_YEARLY_PLAN_PRICES_USD = {
  START: yearlyFromMonthly(CANONICAL_MONTHLY_PLAN_PRICES_USD.START),
  BUSINESS: yearlyFromMonthly(CANONICAL_MONTHLY_PLAN_PRICES_USD.BUSINESS),
  PRO: yearlyFromMonthly(CANONICAL_MONTHLY_PLAN_PRICES_USD.PRO),
} as const satisfies Record<PlanCode, number>

export function canonicalPlanPriceMinor(
  plan: PlanCode,
  currency: BillingCurrency,
  period: BillingPeriod,
): number {
  if (currency === 'RUB')
    return period === 'MONTH'
      ? CANONICAL_MONTHLY_PLAN_PRICES_RUB[plan]
      : CANONICAL_YEARLY_PLAN_PRICES_RUB[plan]
  return period === 'MONTH'
    ? CANONICAL_MONTHLY_PLAN_PRICES_USD[plan]
    : CANONICAL_YEARLY_PLAN_PRICES_USD[plan]
}

/**
 * Monthly add-ons sold on top of a plan and billed with it: one extra CRM, and one pack of
 * AI_REQUEST_PACK_SIZE requests a month (approved 2026-10-20: 1000 requests for 990 RUB).
 */
export const CANONICAL_MONTHLY_ADDON_PRICES_RUB = {
  CRM_SLOT: 34_900,
  AI_REQUEST_PACK: 99_000,
} as const

/** What each paid legacy plan includes. Free access is resolved separately. */
export const PLAN_TERMS = {
  START: { crm: 1, aiRequests: 500 },
  BUSINESS: { crm: 3, aiRequests: 1_500 },
  PRO: { crm: 10, aiRequests: 5_000 },
} as const satisfies Record<PlanCode, { crm: number; aiRequests: number }>

/** AI requests a month in one paid pack. */
export const AI_REQUEST_PACK_SIZE = 1_000

/**
 * Commercially there is no limit on extra CRMs or historical AI packs; this is only a sanity bound
 * for one subscription so a typo cannot produce an absurd provider charge.
 */
export const MAX_ADDON_QUANTITY = 999

/**
 * Operator-granted workspaces (internal/owner accounts) carry this business-connection limit.
 * Paid plan changes never lower it, and AI requests are not metered for them.
 */
export const OPERATOR_UNLIMITED = 2_147_483_647

/**
 * How many extra CRMs and AI request packs each plan of the 2026-10 (and 2026-11) list may add.
 * The 2026-12 list derives its caps from its terms: see {@link planAddonCaps}.
 */
export const PLAN_ADDON_LIMITS = {
  START: { crm: 1, aiRequestPacks: 1 },
  BUSINESS: { crm: 6, aiRequestPacks: 3 },
  PRO: { crm: MAX_ADDON_QUANTITY, aiRequestPacks: MAX_ADDON_QUANTITY },
} as const satisfies Record<PlanCode, { crm: number; aiRequestPacks: number }>

/**
 * Most extra CRMs and AI packs (of `packUnit` credits) a plan may hold. On the 2026-12 list a plan
 * with all its add-ons stays strictly below the next plan's base, for CRMs and for credits, so
 * plans never overlap: Start 2 CRM + 2 extra < 5; Business 5 + 9 < 15; Start 500 credits + 2×500 <
 * 2 000 (no +2 000 or +5 000 pack); Business 2 000 + 7×500 or 1×2 000 < 6 000 (no +5 000 pack).
 * Pro has no cap. Other lists keep {@link PLAN_ADDON_LIMITS}.
 */
export function planAddonCaps(
  catalog: CatalogVersion,
  planCode: PlanCode,
  packUnit?: number,
): { crm: number; aiRequestPacks: number } {
  if (catalog !== REPRICED_CATALOG) return PLAN_ADDON_LIMITS[planCode]
  const next = PLAN_CODES[PLAN_CODES.indexOf(planCode) + 1]
  if (!next) return { crm: MAX_ADDON_QUANTITY, aiRequestPacks: MAX_ADDON_QUANTITY }
  const own = REPRICED_PLAN_TERMS[planCode]
  const above = REPRICED_PLAN_TERMS[next]
  const unit = packUnit ?? defaultAiPackUnit(catalog)
  return {
    crm: Math.max(0, above.crm - own.crm - 1),
    aiRequestPacks: Math.max(0, Math.ceil((above.aiRequests - own.aiRequests) / unit) - 1),
  }
}

/**
 * Whether the add-ons fit the plan. With `catalog` (and the pack size) this is the exact check;
 * without it, the loosest cap of any list, for early request validation before the price is known.
 */
export function addonsWithinPlan(
  planCode: PlanCode,
  addons: { crm: number; aiRequestPacks: number },
  on?: { catalog: CatalogVersion; packUnit?: number },
): boolean {
  const caps = on
    ? [planAddonCaps(on.catalog, planCode, on.packUnit)]
    : [
        PLAN_ADDON_LIMITS[planCode],
        planAddonCaps(REPRICED_CATALOG, planCode, AERA2_CREDIT_PACKS[0].credits),
      ]
  return caps.some((cap) => addons.crm <= cap.crm && addons.aiRequestPacks <= cap.aiRequestPacks)
}

export function planConnectionLimit(
  planCode: PlanCode,
  extraCrm: number,
  catalog: CatalogVersion = LEGACY_CATALOG,
): number {
  return planSourceAllowance(catalog, planCode) + extraCrm
}

export function aiRequestLimit(input: {
  planCode: PlanCode | null
  aiRequestPacks: number
  /** Requests in each bought pack, from its price. Packs sold before 2026-10-20 hold 500. */
  requestsPerPack?: number
  operatorUnlimited: boolean
  /** The price list the base plan was bought from; 2026-10 when unknown. */
  catalog?: CatalogVersion
}): number {
  if (input.operatorUnlimited) return OPERATOR_UNLIMITED
  return (
    planAiAllowance(input.catalog ?? LEGACY_CATALOG, input.planCode ?? 'START') +
    input.aiRequestPacks * (input.requestsPerPack ?? AI_REQUEST_PACK_SIZE)
  )
}

function addUtcMonths(time: number, months: number): number {
  const date = new Date(time)
  const day = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() + months)
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
  date.setUTCDate(Math.min(day, lastDay))
  return date.getTime()
}

export function aiUsagePeriod(
  subscription: { currentPeriodStart: string | null; currentPeriodEnd: string | null } | undefined,
  at: Date,
): { start: string; end: string } {
  const time = at.getTime()
  if (subscription?.currentPeriodStart && subscription.currentPeriodEnd) {
    const start = Date.parse(subscription.currentPeriodStart)
    const end = Date.parse(subscription.currentPeriodEnd)
    if (time >= start && time < end) {
      let windowStart = start
      for (let month = 1; ; month += 1) {
        const windowEnd = Math.min(addUtcMonths(start, month), end)
        if (time < windowEnd)
          return {
            start: new Date(windowStart).toISOString(),
            end: new Date(windowEnd).toISOString(),
          }
        windowStart = windowEnd
      }
    }
  }
  return {
    start: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)).toISOString(),
    end: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)).toISOString(),
  }
}

export function priceIsActive(
  price: Pick<PlanPrice | IntegrationSlotPrice | AiRequestPackPrice, 'activeFrom' | 'activeUntil'>,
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
  currency: BillingCurrency = 'RUB',
): PlanPrice | null {
  const active = prices.filter(
    (price) =>
      price.planId === planId &&
      price.billingPeriod === period &&
      price.currency === currency &&
      priceIsActive(price, at),
  )
  if (active.length > 1)
    throw new Error(`Multiple active prices for plan ${planId} / ${period} / ${currency}`)
  return active[0] ?? null
}

export function activeIntegrationSlotPrice(
  prices: readonly IntegrationSlotPrice[],
  period: BillingPeriod,
  at: Date,
  currency: BillingCurrency = 'RUB',
): IntegrationSlotPrice | null {
  const active = prices.filter(
    (price) =>
      price.unitSlots === 1 &&
      price.billingPeriod === period &&
      price.currency === currency &&
      priceIsActive(price, at),
  )
  if (active.length > 1)
    throw new Error(`Multiple active integration-slot unit prices for ${period} / ${currency}`)
  return active[0] ?? null
}

export function activeAiRequestPackPrice(
  prices: readonly AiRequestPackPrice[],
  period: BillingPeriod,
  at: Date,
  currency: BillingCurrency = 'RUB',
): AiRequestPackPrice | null {
  const active = prices.filter(
    (price) =>
      price.unitRequests === AI_REQUEST_PACK_SIZE &&
      price.billingPeriod === period &&
      price.currency === currency &&
      priceIsActive(price, at),
  )
  if (active.length > 1)
    throw new Error(`Multiple active AI request pack prices for ${period} / ${currency}`)
  return active[0] ?? null
}

export function isAddonQuantity(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_ADDON_QUANTITY
  )
}

export function assertSubscriptionItemPricing(
  item: Pick<
    SubscriptionItem,
    'type' | 'planPriceId' | 'integrationSlotPriceId' | 'aiRequestPackPriceId' | 'quantity'
  >,
): void {
  if (!Number.isInteger(item.quantity) || item.quantity < 1)
    throw new Error('Subscription item quantity must be a positive integer')

  if (item.type === 'BASE_PLAN') {
    if (item.quantity !== 1) throw new Error('BASE_PLAN quantity must equal 1')
    if (
      item.planPriceId === null ||
      item.integrationSlotPriceId !== null ||
      item.aiRequestPackPriceId !== null
    )
      throw new Error('BASE_PLAN requires plan price and forbids add-on prices')
    return
  }

  if (item.quantity > MAX_ADDON_QUANTITY)
    throw new Error(`${item.type} quantity cannot exceed ${MAX_ADDON_QUANTITY}`)

  if (item.type === 'CRM_SLOT') {
    if (
      item.planPriceId !== null ||
      item.integrationSlotPriceId === null ||
      item.aiRequestPackPriceId !== null
    )
      throw new Error('CRM_SLOT requires integration-slot price and forbids other prices')
    return
  }

  if (
    item.planPriceId !== null ||
    item.integrationSlotPriceId !== null ||
    item.aiRequestPackPriceId === null
  )
    throw new Error('AI_REQUEST_PACK requires AI request pack price and forbids other prices')
}

export function assertCheckoutSlotSelection(
  checkout: Pick<CheckoutAttempt, 'integrationSlotPriceId' | 'integrationSlotQuantity'>,
): void {
  const quantity = checkout.integrationSlotQuantity
  if (!isAddonQuantity(quantity))
    throw new Error(
      `Checkout integration-slot quantity must be an integer between 0 and ${MAX_ADDON_QUANTITY}`,
    )
  if (quantity === 0 && checkout.integrationSlotPriceId !== null)
    throw new Error('Base-plan-only checkout must not reference an integration-slot price')
  if (quantity > 0 && checkout.integrationSlotPriceId === null)
    throw new Error('Checkout with paid integration slots requires an integration-slot price')
}

export function assertCheckoutAiPackSelection(
  checkout: Pick<CheckoutAttempt, 'aiRequestPackPriceId' | 'aiRequestPackQuantity'>,
): void {
  const quantity = checkout.aiRequestPackQuantity
  if (!isAddonQuantity(quantity))
    throw new Error(
      `Checkout AI request pack quantity must be an integer between 0 and ${MAX_ADDON_QUANTITY}`,
    )
  if (quantity === 0 && checkout.aiRequestPackPriceId !== null)
    throw new Error('Checkout without AI packs must not reference an AI request pack price')
  if (quantity > 0 && checkout.aiRequestPackPriceId === null)
    throw new Error('Checkout with AI request packs requires an AI request pack price')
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

/** AI request usage of one workspace in its current metering period. */
export type AiRequestUsage = {
  limit: number
  used: number
  remaining: number
  periodStart: string
  periodEnd: string
  bucket?: AiAllowanceBucket
}

export function aiRequestUsage(input: {
  limit: number
  used: number
  periodStart: string
  periodEnd: string
  bucket?: AiAllowanceBucket
}): AiRequestUsage {
  const limit = Math.max(0, Math.floor(input.limit))
  const used = Math.max(0, Math.floor(input.used))
  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    ...(input.bucket ? { bucket: input.bucket } : {}),
  }
}

/** Server-side AI request quota. `consume` is atomic: it never lets `used` exceed `limit`. */
export interface AiRequestMeter {
  getUsage(workspaceId: string, at: Date): Promise<AiRequestUsage>
  /**
   * With `key`, the request is taken once per key: a repeat (a retried job) is allowed without
   * spending again.
   */
  consume(
    workspaceId: string,
    at: Date,
    options?: AiConsumeOptions,
  ): Promise<{ allowed: boolean; usage: AiRequestUsage }>
  /** The credit charging rules that apply to the workspace now (2026-10 when omitted). */
  creditRules?(workspaceId: string, at: Date): Promise<AiCreditRules>
}

export interface AiConsumeOptions {
  /** Taken once per key: a repeat (a retried job) is allowed without spending again. */
  key?: string
  /** Credits this work costs (default 1). A long call costs more than a short question. */
  units?: number
  /**
   * Work already done (a call turned out longer than its estimate): the credits are taken even
   * past the limit, so the allowance shows the real spend and the next request is refused.
   */
  force?: boolean
}

/** One AI credit per started minute of a call recording. */
export const CALL_CREDIT_MINUTE_MS = 60_000

/**
 * How many AI credits each kind of AI work costs. One table, versioned: a workspace is charged by
 * the version of the price list its plan was bought from, so a change here never reprices a period
 * that is already paid. CRM operations (cards, deals, tasks, rights, import/export) cost nothing.
 *
 * 2026-12 follows the owner's AI-cost policy: one credit is planned as at most ~0.50 RUB of model
 * capacity; a standard answer (~2k/0.5k tokens ≈ 0.23 RUB) is 1 credit; a call is transcribed at
 * 44 credits per audio hour (STT ≈ 21.96 RUB/hour), rounded up per started second, plus 2 for the
 * text analysis of the transcript (≈ a large 10k/1.2k-token analysis ≈ 0.94 RUB).
 */
export const AI_CREDIT_RULES = {
  '2026-10': {
    version: '2026-10',
    askAnswer: 1,
    callAudioPerHour: 60,
    callAnalysis: 0,
    crmOperation: 0,
  },
  '2026-12': {
    version: '2026-12',
    askAnswer: 1,
    callAudioPerHour: 44,
    callAnalysis: 2,
    crmOperation: 0,
  },
} as const satisfies Record<
  string,
  {
    version: string
    /** One Ask AERA answer, whatever the number of model steps. */
    askAnswer: number
    /** Transcription, per hour of audio; charged per started second, at least 1. */
    callAudioPerHour: number
    /** Text analysis of a transcribed call, on top of the audio. */
    callAnalysis: number
    crmOperation: 0
  }
>
export type AiCreditRules = (typeof AI_CREDIT_RULES)[keyof typeof AI_CREDIT_RULES]

/** The charging rules of a price list: 2026-10 keeps its own; newer lists use 2026-12. */
export function aiCreditRules(catalog: CatalogVersion): AiCreditRules {
  return catalog === LEGACY_CATALOG ? AI_CREDIT_RULES['2026-10'] : AI_CREDIT_RULES['2026-12']
}

/**
 * Credits a call analysis costs under `rules`: the audio by length (at least one) plus the text
 * analysis. Unknown length is charged as the minimum now; the rest is taken once the provider
 * reports the real length.
 */
export function callCredits(
  durationMs: number | null | undefined,
  rules: AiCreditRules = AI_CREDIT_RULES['2026-10'],
): number {
  const known = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
  const audio = known
    ? Math.max(1, Math.ceil((durationMs * rules.callAudioPerHour) / 3_600_000))
    : 1
  return audio + rules.callAnalysis
}

/**
 * Price lists. Every price row names its list; a subscription keeps the terms of the list it was
 * bought from, so moving new sales to AERA 2.0 never changes what existing subscribers have.
 * 2026-10 is the list sold until AERA 2.0; 2026-11 is AERA 2.0 (Free / Start / Business / Pro).
 */
export const CATALOG_VERSIONS = ['2026-10', '2026-11', '2026-12'] as const
export type CatalogVersion = (typeof CATALOG_VERSIONS)[number]
export const LEGACY_CATALOG: CatalogVersion = '2026-10'
export const AERA2_CATALOG: CatalogVersion = '2026-11'
/**
 * The owner-approved paid price list: new prices, seats, AI requests and sources for Start /
 * Business / Pro, with −20% for a year paid in advance and AI credit packs. The extra CRM keeps
 * its price.
 */
export const REPRICED_CATALOG: CatalogVersion = '2026-12'

export function isCatalogVersion(value: unknown): value is CatalogVersion {
  return typeof value === 'string' && (CATALOG_VERSIONS as readonly string[]).includes(value)
}

export const AERA2_PLAN_CODES = ['FREE', ...PLAN_CODES] as const
export type Aera2PlanCode = (typeof AERA2_PLAN_CODES)[number]

export type Aera2PlanTerms = {
  /** People who can sign in to the workspace; no charge per seat inside the limit. */
  seats: number
  /** AI credits a month. Free gets its credits once, not every month. */
  aiCredits: number
  aiCreditsOnce: boolean
  /** External business sources; AERA's own CRM never takes one of these. */
  externalSources: number
  contacts: number
  openDeals: number
  /** Pipelines, or null without an artificial limit. */
  pipelines: number | null
  deepAnalytics: boolean
}

/** AERA 2.0 terms (strategy of 2026-11-13). Data limits still need a load check before the offer. */
export const AERA2_PLAN_TERMS = {
  FREE: {
    seats: 2,
    aiCredits: 15,
    aiCreditsOnce: true,
    externalSources: 0,
    contacts: 1_000,
    openDeals: 100,
    pipelines: 1,
    deepAnalytics: false,
  },
  START: {
    seats: 5,
    aiCredits: 500,
    aiCreditsOnce: false,
    externalSources: 2,
    contacts: 30_000,
    openDeals: 3_000,
    pipelines: 3,
    deepAnalytics: true,
  },
  BUSINESS: {
    seats: 50,
    aiCredits: 2_000,
    aiCreditsOnce: false,
    externalSources: 5,
    contacts: 100_000,
    openDeals: 20_000,
    pipelines: null,
    deepAnalytics: true,
  },
  PRO: {
    seats: 100,
    aiCredits: 6_000,
    aiCreditsOnce: false,
    externalSources: 15,
    contacts: 300_000,
    openDeals: 60_000,
    pipelines: null,
    deepAnalytics: true,
  },
} as const satisfies Record<Aera2PlanCode, Aera2PlanTerms>

export const AERA2_YEARLY_DISCOUNT = 0.2

export const AERA2_MONTHLY_PLAN_PRICES_RUB = {
  START: 149_000,
  BUSINESS: 499_000,
  PRO: 1_199_000,
} as const satisfies Record<PlanCode, number>

export const AERA2_YEARLY_PLAN_PRICES_RUB = {
  START: Math.round(AERA2_MONTHLY_PLAN_PRICES_RUB.START * 12 * (1 - AERA2_YEARLY_DISCOUNT)),
  BUSINESS: Math.round(AERA2_MONTHLY_PLAN_PRICES_RUB.BUSINESS * 12 * (1 - AERA2_YEARLY_DISCOUNT)),
  PRO: Math.round(AERA2_MONTHLY_PLAN_PRICES_RUB.PRO * 12 * (1 - AERA2_YEARLY_DISCOUNT)),
} as const satisfies Record<PlanCode, number>

/** Extra AI credits a month, bought on top of a plan. */
export const AERA2_CREDIT_PACKS = [
  { credits: 500, amountMinor: 99_000 },
  { credits: 2_000, amountMinor: 299_000 },
  { credits: 5_000, amountMinor: 699_000 },
] as const

export const AI_PACK_UNITS = [500, 1_000, 2_000, 5_000] as const

/**
 * What each plan of the 2026-12 list includes. A plan is limited only by its external CRMs /
 * integrations and its AI credits: no seats, contact, deal or pipeline limits.
 */
export const REPRICED_PLAN_TERMS = {
  START: { crm: 2, aiRequests: 500 },
  BUSINESS: { crm: 5, aiRequests: 2_000 },
  PRO: { crm: 15, aiRequests: 6_000 },
} as const satisfies Record<PlanCode, { crm: number; aiRequests: number }>

/** 2026-12 monthly RUB prices in kopecks: 1 490 / 4 990 / 11 990 RUB. */
export const REPRICED_MONTHLY_PLAN_PRICES_RUB = {
  START: 149_000,
  BUSINESS: 499_000,
  PRO: 1_199_000,
} as const satisfies Record<PlanCode, number>

/** A 2026-12 plan paid for a year in advance: twelve monthly prices less this share. */
export const REPRICED_YEARLY_DISCOUNT = 0.2

/** 2026-12 yearly RUB prices: 14 304 / 47 904 / 115 104 RUB (−20% on twelve months). */
export const REPRICED_YEARLY_PLAN_PRICES_RUB = {
  START: Math.round(REPRICED_MONTHLY_PLAN_PRICES_RUB.START * 12 * (1 - REPRICED_YEARLY_DISCOUNT)),
  BUSINESS: Math.round(
    REPRICED_MONTHLY_PLAN_PRICES_RUB.BUSINESS * 12 * (1 - REPRICED_YEARLY_DISCOUNT),
  ),
  PRO: Math.round(REPRICED_MONTHLY_PLAN_PRICES_RUB.PRO * 12 * (1 - REPRICED_YEARLY_DISCOUNT)),
} as const satisfies Record<PlanCode, number>

/** AI requests (2026-10, 2026-12) or AI credits (2026-11) a paid plan includes each month. */
export function planAiAllowance(catalog: CatalogVersion, planCode: PlanCode): number {
  if (catalog === AERA2_CATALOG) return AERA2_PLAN_TERMS[planCode].aiCredits
  if (catalog === REPRICED_CATALOG) return REPRICED_PLAN_TERMS[planCode].aiRequests
  return PLAN_TERMS[planCode].aiRequests
}

/** External sources a paid plan includes before extra slots. */
export function planSourceAllowance(catalog: CatalogVersion, planCode: PlanCode): number {
  if (catalog === AERA2_CATALOG) return AERA2_PLAN_TERMS[planCode].externalSources
  if (catalog === REPRICED_CATALOG) return REPRICED_PLAN_TERMS[planCode].crm
  return PLAN_TERMS[planCode].crm
}

/**
 * People a paid plan lets into the workspace, or null when the plan sets no seat limit (2026-10
 * keeps the workspace's own; 2026-12 has no seats).
 */
export function planSeatAllowance(catalog: CatalogVersion, planCode: PlanCode): number | null {
  if (catalog === AERA2_CATALOG) return AERA2_PLAN_TERMS[planCode].seats
  return null
}

export type CatalogPriceRows = {
  planPrices: Array<{
    id: string
    planCode: PlanCode
    currency: 'RUB'
    amountMinor: number
    billingPeriod: BillingPeriod
    activeFrom: string
    catalogVersion: CatalogVersion
  }>
  aiPackPrices: Array<{
    id: string
    unitRequests: number
    currency: 'RUB'
    amountMinor: number
    billingPeriod: BillingPeriod
    activeFrom: string
    catalogVersion: CatalogVersion
  }>
}

/** Pack size sold when the buyer does not name one: 1 000 on 2026-10, 500 on newer lists. */
export function defaultAiPackUnit(catalog: CatalogVersion): number {
  return catalog === LEGACY_CATALOG ? AI_REQUEST_PACK_SIZE : AERA2_CREDIT_PACKS[0].credits
}

/**
 * The AERA 2.0 rows an operator adds to start selling it from `activeFrom`. Nothing adds them on
 * deploy: new public prices go live only on the owner's explicit decision.
 */
export function aera2CatalogPriceRows(activeFrom: string): CatalogPriceRows {
  const stamp = activeFrom.slice(0, 10).replaceAll('-', '_')
  const planPrices = PLAN_CODES.flatMap((plan) =>
    BILLING_PERIODS.map((period) => ({
      id: `price_${plan.toLowerCase()}_${period.toLowerCase()}_rub_${stamp}`,
      planCode: plan,
      currency: 'RUB' as const,
      amountMinor:
        period === 'MONTH'
          ? AERA2_MONTHLY_PLAN_PRICES_RUB[plan]
          : AERA2_YEARLY_PLAN_PRICES_RUB[plan],
      billingPeriod: period,
      activeFrom,
      catalogVersion: AERA2_CATALOG,
    })),
  )
  // A yearly plan pays for its packs for twelve months at once, without a discount.
  const aiPackPrices = AERA2_CREDIT_PACKS.flatMap((pack) =>
    BILLING_PERIODS.map((period) => ({
      id: `ai_credit_pack_${pack.credits}_${period.toLowerCase()}_rub_${stamp}`,
      unitRequests: pack.credits,
      currency: 'RUB' as const,
      amountMinor: period === 'MONTH' ? pack.amountMinor : pack.amountMinor * 12,
      billingPeriod: period,
      activeFrom,
      catalogVersion: AERA2_CATALOG,
    })),
  )
  return { planPrices, aiPackPrices }
}

/**
 * The 2026-12 rows an operator adds to start selling the approved prices from `activeFrom`: the
 * three plans for both periods and the three AI credit packs. Nothing adds them on deploy.
 */
export function repricedCatalogPriceRows(activeFrom: string): CatalogPriceRows {
  const stamp = activeFrom.slice(0, 10).replaceAll('-', '_')
  const planPrices = PLAN_CODES.flatMap((plan) =>
    BILLING_PERIODS.map((period) => ({
      id: `price_${plan.toLowerCase()}_${period.toLowerCase()}_rub_v2026_12_${stamp}`,
      planCode: plan,
      currency: 'RUB' as const,
      amountMinor:
        period === 'MONTH'
          ? REPRICED_MONTHLY_PLAN_PRICES_RUB[plan]
          : REPRICED_YEARLY_PLAN_PRICES_RUB[plan],
      billingPeriod: period,
      activeFrom,
      catalogVersion: REPRICED_CATALOG,
    })),
  )
  // Credit packs +500 / +2 000 / +5 000 for 990 / 2 990 / 6 990 RUB a month. Their credits are
  // valid in the paid period's monthly window and never carry over. A yearly plan pays its packs
  // for twelve months at once, without a discount.
  const aiPackPrices = AERA2_CREDIT_PACKS.flatMap((pack) =>
    BILLING_PERIODS.map((period) => ({
      id: `ai_credit_pack_${pack.credits}_${period.toLowerCase()}_rub_v2026_12_${stamp}`,
      unitRequests: pack.credits,
      currency: 'RUB' as const,
      amountMinor: period === 'MONTH' ? pack.amountMinor : pack.amountMinor * 12,
      billingPeriod: period,
      activeFrom,
      catalogVersion: REPRICED_CATALOG,
    })),
  )
  return { planPrices, aiPackPrices }
}

/**
 * Record and seat limits for a workspace, or null when none apply. Only a plan bought on the
 * AERA 2.0 draft list (2026-11) has them. 2026-10 and 2026-12 plans, the Free plan and
 * operator-granted workspaces have none.
 */
export function aera2WorkspaceTerms(input: {
  paid: boolean
  planCode: PlanCode | null
  catalog: CatalogVersion
  operatorUnlimited: boolean
}): (Aera2PlanTerms & { plan: Aera2PlanCode }) | null {
  if (input.operatorUnlimited) return null
  if (input.paid && input.planCode && input.catalog === AERA2_CATALOG)
    return { plan: input.planCode, ...AERA2_PLAN_TERMS[input.planCode] }
  return null
}

/**
 * The Free plan (0, after an unpaid 7×24h trial): the same CRM with no seat or record limits; it
 * differs only by no external integrations and 15 AI credits once.
 */
export const FREE_PLAN_TERMS = {
  aiCredits: 15,
  aiCreditsOnce: true,
  externalSources: 0,
} as const
