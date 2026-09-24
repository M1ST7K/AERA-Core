/**
 * Commercial catalog, entitlements and subscription lifecycle.
 * Prices are the approved v1 RUB amounts in minor units (kopecks). Do not invent prices.
 * No payment-provider names live here.
 */

export const BILLING_CURRENCY = 'RUB'
export const TRIAL_DAYS = 7
export const FAILED_PAYMENT_GRACE_DAYS = 3
export const DEFAULT_RETENTION_DAYS = 30
export const MAX_CRM_CONNECTIONS = 10
export const INCLUDED_CRM_CONNECTIONS = 1
export const AUTO_TOP_UP_THRESHOLD_PERCENT = 10

/** 12 months billed as 10. */
export const ANNUAL_MONTHS_CHARGED = 10

export const PLAN_IDS = ['start', 'business', 'pro', 'enterprise'] as const
export type PlanId = (typeof PLAN_IDS)[number]

export const BILLING_INTERVALS = ['month', 'year'] as const
export type BillingInterval = (typeof BILLING_INTERVALS)[number]

export const CRM_PACKAGE_IDS = ['none', 'plus1', 'plus3', 'plus5', 'plus9'] as const
export type CrmPackageId = (typeof CRM_PACKAGE_IDS)[number]

export const ADDON_IDS = ['ai_pro', 'analytics_pro', 'call_intelligence', 'white_label'] as const
export type AddonId = (typeof ADDON_IDS)[number]

export const AI_PACKAGE_IDS = ['ai_5k', 'ai_20k', 'ai_50k', 'ai_200k'] as const
export type AiPackageId = (typeof AI_PACKAGE_IDS)[number]

export const SETUP_SERVICE_IDS = ['self', 'setup', 'setup_pro', 'enterprise_onboarding'] as const
export type SetupServiceId = (typeof SETUP_SERVICE_IDS)[number]

export const SUBSCRIPTION_STATUSES = [
  'trialing',
  'active',
  'past_due',
  'paused',
  'canceling',
  'canceled',
] as const
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number]

export const BILLING_EVENT_TYPES = [
  'trial_started',
  'trial_expired',
  'subscription_started',
  'plan_changed',
  'downgrade_scheduled',
  'cancellation_scheduled',
  'reactivated',
  'addon_changed',
  'crm_package_changed',
  'ai_pack_purchased',
  'payment_failed',
  'payment_recovered',
  'auto_top_up_attempted',
] as const
export type BillingEventType = (typeof BILLING_EVENT_TYPES)[number]

export type PlanCatalogEntry = {
  id: PlanId
  /** null = custom / contact sales. Never invent a public starting price. */
  monthlyMinor: number | null
  yearlyMinor: number | null
  recommended: boolean
  maxUsers: number | null
  maxAiActionsPerPeriod: number | null
  maxActiveAutomations: number | null
  maxAutomationExecutionsPerPeriod: number | null
  historyDays: number | null
  apiAccess: boolean
  advancedRoles: boolean
  includes: {
    aiPro: boolean
    analyticsPro: boolean
    callIntelligence: boolean
    whiteLabel: boolean
  }
}

export const PLAN_CATALOG: Record<PlanId, PlanCatalogEntry> = {
  start: {
    id: 'start',
    monthlyMinor: 299_000,
    yearlyMinor: 2_990_000,
    recommended: false,
    maxUsers: 3,
    maxAiActionsPerPeriod: 2_000,
    maxActiveAutomations: 10,
    maxAutomationExecutionsPerPeriod: 5_000,
    historyDays: 30,
    apiAccess: false,
    advancedRoles: false,
    includes: { aiPro: false, analyticsPro: false, callIntelligence: false, whiteLabel: false },
  },
  business: {
    id: 'business',
    monthlyMinor: 699_000,
    yearlyMinor: 6_990_000,
    recommended: true,
    maxUsers: 15,
    maxAiActionsPerPeriod: 10_000,
    maxActiveAutomations: 50,
    maxAutomationExecutionsPerPeriod: 50_000,
    historyDays: 180,
    apiAccess: true,
    advancedRoles: true,
    includes: { aiPro: false, analyticsPro: false, callIntelligence: false, whiteLabel: false },
  },
  pro: {
    id: 'pro',
    monthlyMinor: 1_499_000,
    yearlyMinor: 14_990_000,
    recommended: false,
    maxUsers: 50,
    maxAiActionsPerPeriod: 50_000,
    maxActiveAutomations: null,
    maxAutomationExecutionsPerPeriod: 250_000,
    historyDays: null,
    apiAccess: true,
    advancedRoles: true,
    includes: { aiPro: true, analyticsPro: true, callIntelligence: false, whiteLabel: false },
  },
  enterprise: {
    id: 'enterprise',
    monthlyMinor: null,
    yearlyMinor: null,
    recommended: false,
    maxUsers: null,
    maxAiActionsPerPeriod: null,
    maxActiveAutomations: null,
    maxAutomationExecutionsPerPeriod: null,
    historyDays: null,
    apiAccess: true,
    advancedRoles: true,
    includes: { aiPro: true, analyticsPro: true, callIntelligence: false, whiteLabel: false },
  },
}

export type CrmPackageCatalogEntry = {
  id: CrmPackageId
  extraSlots: number
  monthlyMinor: number
}

export const CRM_PACKAGE_CATALOG: Record<CrmPackageId, CrmPackageCatalogEntry> = {
  none: { id: 'none', extraSlots: 0, monthlyMinor: 0 },
  plus1: { id: 'plus1', extraSlots: 1, monthlyMinor: 149_000 },
  plus3: { id: 'plus3', extraSlots: 3, monthlyMinor: 349_000 },
  plus5: { id: 'plus5', extraSlots: 5, monthlyMinor: 499_000 },
  plus9: { id: 'plus9', extraSlots: 9, monthlyMinor: 799_000 },
}

export type AddonCatalogEntry = {
  id: AddonId
  monthlyMinor: number
  yearlyMinor: number
  /** Plans that may purchase the add-on. Included-in-plan is separate. */
  availableOn: readonly PlanId[]
}

export const ADDON_CATALOG: Record<AddonId, AddonCatalogEntry> = {
  ai_pro: {
    id: 'ai_pro',
    monthlyMinor: 249_000,
    yearlyMinor: 2_490_000,
    availableOn: ['start', 'business'],
  },
  analytics_pro: {
    id: 'analytics_pro',
    monthlyMinor: 199_000,
    yearlyMinor: 1_990_000,
    availableOn: ['business'],
  },
  call_intelligence: {
    id: 'call_intelligence',
    monthlyMinor: 299_000,
    yearlyMinor: 2_990_000,
    availableOn: ['start', 'business', 'pro'],
  },
  white_label: {
    id: 'white_label',
    monthlyMinor: 999_000,
    yearlyMinor: 9_990_000,
    availableOn: ['business', 'pro'],
  },
}

export type AiPackageCatalogEntry = {
  id: AiPackageId
  actions: number
  priceMinor: number
}

export const AI_PACKAGE_CATALOG: Record<AiPackageId, AiPackageCatalogEntry> = {
  ai_5k: { id: 'ai_5k', actions: 5_000, priceMinor: 99_000 },
  ai_20k: { id: 'ai_20k', actions: 20_000, priceMinor: 299_000 },
  ai_50k: { id: 'ai_50k', actions: 50_000, priceMinor: 599_000 },
  ai_200k: { id: 'ai_200k', actions: 200_000, priceMinor: 1_499_000 },
}

export type SetupServiceCatalogEntry = {
  id: SetupServiceId
  priceMinor: number | null
}

export const SETUP_SERVICE_CATALOG: Record<SetupServiceId, SetupServiceCatalogEntry> = {
  self: { id: 'self', priceMinor: 0 },
  setup: { id: 'setup', priceMinor: 2_490_000 },
  setup_pro: { id: 'setup_pro', priceMinor: 5_990_000 },
  enterprise_onboarding: { id: 'enterprise_onboarding', priceMinor: null },
}

/** Trial is Business-level product experience with tighter quantitative caps. */
export const TRIAL_LIMITS = {
  maxCrmConnections: 1,
  maxUsers: 2,
  aiActionsTotal: 500,
  maxActiveAutomations: 50,
  maxAutomationExecutions: 50_000,
  historyDays: 180,
} as const

export type AddonSelection = Record<AddonId, boolean>

export const EMPTY_ADDONS: AddonSelection = {
  ai_pro: false,
  analytics_pro: false,
  call_intelligence: false,
  white_label: false,
}

export type AutoTopUp = {
  enabled: boolean
  packageId: AiPackageId
  thresholdPercent: number
}

export const DEFAULT_AUTO_TOP_UP: AutoTopUp = {
  enabled: false,
  packageId: 'ai_5k',
  thresholdPercent: AUTO_TOP_UP_THRESHOLD_PERCENT,
}

export type BillingAccount = {
  workspaceId: string
  /** Demo and migrated-unbilled workspaces skip commercial enforcement. */
  exempt: boolean
  status: SubscriptionStatus
  planId: PlanId | null
  interval: BillingInterval | null
  trialStartedAt: string | null
  trialEndsAt: string | null
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  scheduledPlanId: PlanId | null
  scheduledInterval: BillingInterval | null
  crmPackageId: CrmPackageId
  addons: AddonSelection
  scheduledAddons: AddonSelection | null
  autoTopUp: AutoTopUp
  extraAiActions: number
  retentionDays: number
  pastDueSince: string | null
  providerCustomerId: string | null
  providerSubscriptionId: string | null
}

export type BillingUsage = {
  workspaceId: string
  periodStart: string
  periodEnd: string
  aiActionsUsed: number
  automationExecutionsUsed: number
}

export type BillingQuoteLine = {
  code: string
  amountMinor: number
}

export type BillingQuote = {
  currency: typeof BILLING_CURRENCY
  dueNowMinor: number
  recurringMinor: number
  interval: BillingInterval | null
  lines: BillingQuoteLine[]
  warnings: string[]
}

export type EffectiveEntitlements = {
  maxCrmConnections: number
  maxUsers: number
  maxAiActions: number
  aiAllowanceKind: 'trial_total' | 'period'
  maxActiveAutomations: number | null
  maxAutomationExecutions: number | null
  historyDays: number | null
  apiAccess: boolean
  advancedRoles: boolean
  exportEnabled: boolean
  advancedInsights: boolean
  aiEnabled: boolean
  aiPro: boolean
  analyticsPro: boolean
  callIntelligence: boolean
  whiteLabel: boolean
  writesAllowed: boolean
  aiActionsAllowed: boolean
}

export function emptyBillingAccount(
  workspaceId: string,
  now: Date,
  retentionDays = DEFAULT_RETENTION_DAYS,
): BillingAccount {
  const started = now.toISOString()
  return {
    workspaceId,
    exempt: false,
    status: 'trialing',
    planId: null,
    interval: null,
    trialStartedAt: started,
    trialEndsAt: new Date(now.getTime() + TRIAL_DAYS * 86_400_000).toISOString(),
    currentPeriodStart: started,
    currentPeriodEnd: new Date(now.getTime() + TRIAL_DAYS * 86_400_000).toISOString(),
    cancelAtPeriodEnd: false,
    scheduledPlanId: null,
    scheduledInterval: null,
    crmPackageId: 'none',
    addons: { ...EMPTY_ADDONS },
    scheduledAddons: null,
    autoTopUp: { ...DEFAULT_AUTO_TOP_UP },
    extraAiActions: 0,
    retentionDays,
    pastDueSince: null,
    providerCustomerId: null,
    providerSubscriptionId: null,
  }
}

export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString()
}

export function resolvedStatus(account: BillingAccount, at: Date): SubscriptionStatus {
  if (account.exempt) return account.status
  const t = at.getTime()
  if (account.status === 'trialing' && account.trialEndsAt && t >= Date.parse(account.trialEndsAt))
    return 'paused'
  if (
    account.status === 'canceling' &&
    account.currentPeriodEnd &&
    t >= Date.parse(account.currentPeriodEnd)
  )
    return 'canceled'
  if (
    account.status === 'active' &&
    account.scheduledPlanId &&
    account.currentPeriodEnd &&
    t >= Date.parse(account.currentPeriodEnd)
  )
    return 'active'
  if (account.status === 'past_due' && account.pastDueSince) {
    if (t >= Date.parse(addDays(account.pastDueSince, FAILED_PAYMENT_GRACE_DAYS))) return 'paused'
  }
  return account.status
}

export function applyPeriodRollover(account: BillingAccount, at: Date): BillingAccount {
  const status = resolvedStatus(account, at)
  if (account.status === 'trialing' && status === 'paused')
    return { ...account, status: 'paused', extraAiActions: 0 }
  if (account.status === 'canceling' && status === 'canceled')
    return {
      ...account,
      status: 'canceled',
      cancelAtPeriodEnd: false,
      extraAiActions: 0,
    }
  if (
    account.status === 'active' &&
    account.scheduledPlanId &&
    account.currentPeriodEnd &&
    at.getTime() >= Date.parse(account.currentPeriodEnd)
  ) {
    const planId = account.scheduledPlanId
    const interval = account.scheduledInterval ?? account.interval ?? 'month'
    return {
      ...account,
      planId,
      interval,
      scheduledPlanId: null,
      scheduledInterval: null,
      addons: account.scheduledAddons ?? account.addons,
      scheduledAddons: null,
      extraAiActions: 0,
      currentPeriodStart: account.currentPeriodEnd,
      currentPeriodEnd: nextPeriodEnd(account.currentPeriodEnd, interval),
    }
  }
  if (account.status === 'past_due' && status === 'paused') return { ...account, status: 'paused' }
  return account.status === status ? account : { ...account, status }
}

export function nextPeriodEnd(fromIso: string, interval: BillingInterval): string {
  const from = new Date(fromIso)
  if (interval === 'year') {
    from.setUTCFullYear(from.getUTCFullYear() + 1)
    return from.toISOString()
  }
  from.setUTCMonth(from.getUTCMonth() + 1)
  return from.toISOString()
}

export function crmSlots(packageId: CrmPackageId): number {
  return INCLUDED_CRM_CONNECTIONS + CRM_PACKAGE_CATALOG[packageId].extraSlots
}

export function addonEffective(planId: PlanId | null, purchased: AddonSelection): AddonSelection {
  const included = planId ? PLAN_CATALOG[planId].includes : PLAN_CATALOG.business.includes
  return {
    ai_pro: included.aiPro || purchased.ai_pro,
    analytics_pro: included.analyticsPro || purchased.analytics_pro,
    call_intelligence: included.callIntelligence || purchased.call_intelligence,
    white_label: included.whiteLabel || purchased.white_label,
  }
}

export function canPurchaseAddon(planId: PlanId, addonId: AddonId): boolean {
  if (PLAN_CATALOG[planId].includes[addonKey(addonId)]) return false
  return ADDON_CATALOG[addonId].availableOn.includes(planId)
}

function addonKey(id: AddonId): keyof PlanCatalogEntry['includes'] {
  if (id === 'ai_pro') return 'aiPro'
  if (id === 'analytics_pro') return 'analyticsPro'
  if (id === 'call_intelligence') return 'callIntelligence'
  return 'whiteLabel'
}

export function planPriceMinor(planId: PlanId, interval: BillingInterval): number | null {
  const plan = PLAN_CATALOG[planId]
  return interval === 'year' ? plan.yearlyMinor : plan.monthlyMinor
}

export function recurringAmountMinor(
  account: Pick<BillingAccount, 'planId' | 'interval' | 'crmPackageId' | 'addons'>,
): number | null {
  if (!account.planId || !account.interval) return null
  const base = planPriceMinor(account.planId, account.interval)
  if (base === null) return null
  const crm = CRM_PACKAGE_CATALOG[account.crmPackageId].monthlyMinor
  const crmAmount = account.interval === 'year' ? crm * ANNUAL_MONTHS_CHARGED : crm
  let addons = 0
  for (const id of ADDON_IDS) {
    if (!account.addons[id]) continue
    if (PLAN_CATALOG[account.planId].includes[addonKey(id)]) continue
    const entry = ADDON_CATALOG[id]
    addons += account.interval === 'year' ? entry.yearlyMinor : entry.monthlyMinor
  }
  return base + crmAmount + addons
}

export function effectiveEntitlements(account: BillingAccount, at: Date): EffectiveEntitlements {
  const live = applyPeriodRollover(account, at)
  const writesAllowed = writesAreAllowed(live, at)
  if (live.exempt) {
    return {
      maxCrmConnections: 3,
      maxUsers: 5,
      maxAiActions: 0,
      aiAllowanceKind: 'period',
      maxActiveAutomations: null,
      maxAutomationExecutions: null,
      historyDays: 90,
      apiAccess: false,
      advancedRoles: false,
      exportEnabled: true,
      advancedInsights: false,
      aiEnabled: false,
      aiPro: false,
      analyticsPro: false,
      callIntelligence: false,
      whiteLabel: false,
      writesAllowed: true,
      aiActionsAllowed: false,
    }
  }
  if (live.status === 'trialing') {
    const addons = addonEffective('business', live.addons)
    return {
      maxCrmConnections: TRIAL_LIMITS.maxCrmConnections,
      maxUsers: TRIAL_LIMITS.maxUsers,
      maxAiActions: TRIAL_LIMITS.aiActionsTotal + live.extraAiActions,
      aiAllowanceKind: 'trial_total',
      maxActiveAutomations: TRIAL_LIMITS.maxActiveAutomations,
      maxAutomationExecutions: TRIAL_LIMITS.maxAutomationExecutions,
      historyDays: TRIAL_LIMITS.historyDays,
      apiAccess: true,
      advancedRoles: true,
      exportEnabled: true,
      advancedInsights: true,
      aiEnabled: true,
      aiPro: addons.ai_pro,
      analyticsPro: addons.analytics_pro,
      callIntelligence: addons.call_intelligence,
      whiteLabel: addons.white_label,
      writesAllowed,
      aiActionsAllowed: writesAllowed,
    }
  }
  const planId = live.planId ?? 'start'
  const plan = PLAN_CATALOG[planId]
  const addons = addonEffective(planId, live.addons)
  const paidAccess = writesAllowed && live.status !== 'canceled' && live.status !== 'paused'
  return {
    maxCrmConnections: crmSlots(live.crmPackageId),
    maxUsers: plan.maxUsers ?? Number.MAX_SAFE_INTEGER,
    maxAiActions: (plan.maxAiActionsPerPeriod ?? 0) + live.extraAiActions,
    aiAllowanceKind: 'period',
    maxActiveAutomations: plan.maxActiveAutomations,
    maxAutomationExecutions: plan.maxAutomationExecutionsPerPeriod,
    historyDays: plan.historyDays,
    apiAccess: plan.apiAccess && paidAccess,
    advancedRoles: plan.advancedRoles,
    exportEnabled: true,
    advancedInsights: (planId !== 'start' || addons.analytics_pro) && paidAccess,
    aiEnabled: paidAccess,
    aiPro: addons.ai_pro && paidAccess,
    analyticsPro: addons.analytics_pro && paidAccess,
    callIntelligence: addons.call_intelligence && paidAccess,
    whiteLabel: addons.white_label && paidAccess,
    writesAllowed,
    aiActionsAllowed: paidAccess,
  }
}

export function writesAreAllowed(account: BillingAccount, at: Date): boolean {
  if (account.exempt) return true
  const status = resolvedStatus(account, at)
  return (
    status === 'trialing' || status === 'active' || status === 'canceling' || status === 'past_due'
  )
}

export function remainingFraction(periodStart: string, periodEnd: string, at: Date): number {
  const start = Date.parse(periodStart)
  const end = Date.parse(periodEnd)
  if (!(end > start)) return 0
  return Math.min(1, Math.max(0, (end - at.getTime()) / (end - start)))
}

export function quoteUpgrade(input: {
  fromPlan: PlanId
  toPlan: PlanId
  interval: BillingInterval
  periodStart: string
  periodEnd: string
  at: Date
  crmPackageId: CrmPackageId
  addons: AddonSelection
}): BillingQuote {
  const from = planPriceMinor(input.fromPlan, input.interval)
  const to = planPriceMinor(input.toPlan, input.interval)
  if (from === null || to === null) {
    return {
      currency: BILLING_CURRENCY,
      dueNowMinor: 0,
      recurringMinor: 0,
      interval: input.interval,
      lines: [],
      warnings: ['billing.quote.enterpriseCustom'],
    }
  }
  const fraction = remainingFraction(input.periodStart, input.periodEnd, input.at)
  const dueNowMinor = Math.max(0, Math.round((to - from) * fraction))
  const recurring = recurringAmountMinor({
    planId: input.toPlan,
    interval: input.interval,
    crmPackageId: input.crmPackageId,
    addons: input.addons,
  })
  return {
    currency: BILLING_CURRENCY,
    dueNowMinor,
    recurringMinor: recurring ?? to,
    interval: input.interval,
    lines: [
      { code: 'plan_upgrade_proration', amountMinor: dueNowMinor },
      { code: 'next_recurring', amountMinor: recurring ?? to },
    ],
    warnings: [],
  }
}

export function quoteNewSubscription(planId: PlanId, interval: BillingInterval): BillingQuote {
  const amount = planPriceMinor(planId, interval)
  if (amount === null) {
    return {
      currency: BILLING_CURRENCY,
      dueNowMinor: 0,
      recurringMinor: 0,
      interval,
      lines: [],
      warnings: ['billing.quote.enterpriseCustom'],
    }
  }
  return {
    currency: BILLING_CURRENCY,
    dueNowMinor: amount,
    recurringMinor: amount,
    interval,
    lines: [{ code: 'plan', amountMinor: amount }],
    warnings: [],
  }
}

export function quoteCrmPackageChange(
  from: CrmPackageId,
  to: CrmPackageId,
  interval: BillingInterval,
  periodStart: string,
  periodEnd: string,
  at: Date,
): BillingQuote {
  const fromMinor = CRM_PACKAGE_CATALOG[from].monthlyMinor
  const toMinor = CRM_PACKAGE_CATALOG[to].monthlyMinor
  const fromAmount = interval === 'year' ? fromMinor * ANNUAL_MONTHS_CHARGED : fromMinor
  const toAmount = interval === 'year' ? toMinor * ANNUAL_MONTHS_CHARGED : toMinor
  const dueNowMinor = Math.max(
    0,
    Math.round((toAmount - fromAmount) * remainingFraction(periodStart, periodEnd, at)),
  )
  return {
    currency: BILLING_CURRENCY,
    dueNowMinor,
    recurringMinor: toAmount,
    interval,
    lines: [{ code: 'crm_package', amountMinor: dueNowMinor }],
    warnings: to === from ? ['billing.quote.samePackage'] : [],
  }
}

export function downgradeWarnings(input: {
  toPlan: PlanId
  users: number
  crmUsed: number
  crmPackageId: CrmPackageId
  activeAutomations: number
}): string[] {
  const plan = PLAN_CATALOG[input.toPlan]
  const warnings: string[] = []
  if (plan.maxUsers !== null && input.users > plan.maxUsers) warnings.push('billing.warn.users')
  if (input.crmUsed > crmSlots(input.crmPackageId)) warnings.push('billing.warn.crm')
  if (plan.maxActiveAutomations !== null && input.activeAutomations > plan.maxActiveAutomations)
    warnings.push('billing.warn.automations')
  return warnings
}

export function aiUsageWarning(used: number, limit: number): 70 | 90 | 100 | null {
  if (limit <= 0) return used > 0 ? 100 : null
  const ratio = used / limit
  if (ratio >= 1) return 100
  if (ratio >= 0.9) return 90
  if (ratio >= 0.7) return 70
  return null
}

export function trialDaysRemaining(account: BillingAccount, at: Date): number | null {
  if (resolvedStatus(account, at) !== 'trialing' || !account.trialEndsAt) return null
  return Math.max(0, Math.ceil((Date.parse(account.trialEndsAt) - at.getTime()) / 86_400_000))
}

export function publicCatalog() {
  return {
    currency: BILLING_CURRENCY,
    trialDays: TRIAL_DAYS,
    cardRequiredForTrial: false,
    annualMessageKeys: ['billing.annual.twoMonthsFree', 'billing.annual.twelveForTen'] as const,
    recommendedPlanId: 'business' as const,
    defaultInterval: 'year' as const,
    maxCrmConnections: MAX_CRM_CONNECTIONS,
    includedCrmConnections: INCLUDED_CRM_CONNECTIONS,
    plans: PLAN_IDS.map((id) => ({ ...PLAN_CATALOG[id] })),
    crmPackages: CRM_PACKAGE_IDS.map((id) => ({ ...CRM_PACKAGE_CATALOG[id] })),
    addons: ADDON_IDS.map((id) => ({ ...ADDON_CATALOG[id] })),
    aiPackages: AI_PACKAGE_IDS.map((id) => ({ ...AI_PACKAGE_CATALOG[id] })),
    setupServices: SETUP_SERVICE_IDS.map((id) => ({ ...SETUP_SERVICE_CATALOG[id] })),
  }
}
