import { describe, expect, it } from 'vitest'
import {
  ADDON_CATALOG,
  AI_PACKAGE_CATALOG,
  CRM_PACKAGE_CATALOG,
  PLAN_CATALOG,
  TRIAL_DAYS,
  addonEffective,
  aiUsageWarning,
  applyPeriodRollover,
  canPurchaseAddon,
  crmSlots,
  downgradeWarnings,
  effectiveEntitlements,
  emptyBillingAccount,
  planPriceMinor,
  publicCatalog,
  quoteCrmPackageChange,
  quoteNewSubscription,
  quoteUpgrade,
  remainingFraction,
  resolvedStatus,
  writesAreAllowed,
} from './billing'

const T0 = new Date('2026-09-01T00:00:00.000Z')

describe('pricing catalog', () => {
  it('uses the approved RUB prices and never invents an Enterprise public price', () => {
    expect(PLAN_CATALOG.start.monthlyMinor).toBe(299_000)
    expect(PLAN_CATALOG.business.monthlyMinor).toBe(699_000)
    expect(PLAN_CATALOG.pro.monthlyMinor).toBe(1_499_000)
    expect(PLAN_CATALOG.start.yearlyMinor).toBe(2_990_000)
    expect(PLAN_CATALOG.business.yearlyMinor).toBe(6_990_000)
    expect(PLAN_CATALOG.pro.yearlyMinor).toBe(14_990_000)
    expect(PLAN_CATALOG.enterprise.monthlyMinor).toBeNull()
    expect(PLAN_CATALOG.enterprise.yearlyMinor).toBeNull()
    expect(CRM_PACKAGE_CATALOG.plus1.monthlyMinor).toBe(149_000)
    expect(CRM_PACKAGE_CATALOG.plus3.monthlyMinor).toBe(349_000)
    expect(CRM_PACKAGE_CATALOG.plus5.monthlyMinor).toBe(499_000)
    expect(CRM_PACKAGE_CATALOG.plus9.monthlyMinor).toBe(799_000)
    expect(crmSlots('plus9')).toBe(10)
    expect(AI_PACKAGE_CATALOG.ai_5k.priceMinor).toBe(99_000)
    expect(ADDON_CATALOG.ai_pro.monthlyMinor).toBe(249_000)
    expect(ADDON_CATALOG.analytics_pro.monthlyMinor).toBe(199_000)
    expect(ADDON_CATALOG.call_intelligence.monthlyMinor).toBe(299_000)
    expect(ADDON_CATALOG.white_label.monthlyMinor).toBe(999_000)
    expect(PLAN_CATALOG.business.recommended).toBe(true)
    expect(publicCatalog().cardRequiredForTrial).toBe(false)
    expect(publicCatalog().trialDays).toBe(TRIAL_DAYS)
    expect(TRIAL_DAYS).toBe(7)
  })

  it('includes AI Pro and Analytics Pro in Pro, not Call Intelligence or White Label', () => {
    expect(PLAN_CATALOG.pro.includes).toEqual({
      aiPro: true,
      analyticsPro: true,
      callIntelligence: false,
      whiteLabel: false,
    })
    expect(canPurchaseAddon('pro', 'ai_pro')).toBe(false)
    expect(canPurchaseAddon('pro', 'analytics_pro')).toBe(false)
    expect(canPurchaseAddon('pro', 'call_intelligence')).toBe(true)
    expect(canPurchaseAddon('pro', 'white_label')).toBe(true)
    expect(canPurchaseAddon('start', 'analytics_pro')).toBe(false)
    expect(canPurchaseAddon('start', 'white_label')).toBe(false)
    expect(
      addonEffective('pro', {
        ai_pro: false,
        analytics_pro: false,
        call_intelligence: false,
        white_label: false,
      }),
    ).toMatchObject({
      ai_pro: true,
      analytics_pro: true,
      call_intelligence: false,
      white_label: false,
    })
  })
})

describe('trial and pause', () => {
  it('starts a 7-day trial without a card and pauses when it ends, keeping data', () => {
    const account = emptyBillingAccount('ws1', T0)
    expect(account.status).toBe('trialing')
    expect(account.planId).toBeNull()
    expect(account.trialEndsAt).toBe('2026-09-08T00:00:00.000Z')
    const entitlements = effectiveEntitlements(account, T0)
    expect(entitlements.maxCrmConnections).toBe(1)
    expect(entitlements.maxUsers).toBe(2)
    expect(entitlements.maxAiActions).toBe(500)
    expect(entitlements.writesAllowed).toBe(true)
    expect(entitlements.advancedInsights).toBe(true)
    const expired = applyPeriodRollover(account, new Date('2026-09-08T00:00:00.000Z'))
    expect(expired.status).toBe('paused')
    expect(effectiveEntitlements(expired, new Date('2026-09-08T00:00:00.000Z')).writesAllowed).toBe(
      false,
    )
  })

  it('keeps paid access until period end after cancellation', () => {
    const account = {
      ...emptyBillingAccount('ws1', T0),
      status: 'canceling' as const,
      planId: 'business' as const,
      interval: 'month' as const,
      trialStartedAt: null,
      trialEndsAt: null,
      currentPeriodStart: '2026-09-01T00:00:00.000Z',
      currentPeriodEnd: '2026-10-01T00:00:00.000Z',
      cancelAtPeriodEnd: true,
    }
    expect(writesAreAllowed(account, new Date('2026-09-15T00:00:00.000Z'))).toBe(true)
    expect(resolvedStatus(account, new Date('2026-10-01T00:00:00.000Z'))).toBe('canceled')
    expect(applyPeriodRollover(account, new Date('2026-10-01T00:00:00.000Z')).status).toBe(
      'canceled',
    )
  })

  it('applies a scheduled downgrade only at period end', () => {
    const account = {
      ...emptyBillingAccount('ws1', T0),
      status: 'active' as const,
      planId: 'pro' as const,
      interval: 'month' as const,
      trialStartedAt: null,
      trialEndsAt: null,
      currentPeriodStart: '2026-09-01T00:00:00.000Z',
      currentPeriodEnd: '2026-10-01T00:00:00.000Z',
      scheduledPlanId: 'business' as const,
      scheduledInterval: 'month' as const,
    }
    expect(applyPeriodRollover(account, new Date('2026-09-15T00:00:00.000Z')).planId).toBe('pro')
    expect(applyPeriodRollover(account, new Date('2026-10-01T00:00:00.000Z')).planId).toBe(
      'business',
    )
  })
})

describe('quotes', () => {
  it('prorates an upgrade and never surprises with a full new charge', () => {
    const mid = new Date('2026-09-16T00:00:00.000Z')
    expect(remainingFraction('2026-09-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', mid)).toBe(0.5)
    const quote = quoteUpgrade({
      fromPlan: 'start',
      toPlan: 'business',
      interval: 'month',
      periodStart: '2026-09-01T00:00:00.000Z',
      periodEnd: '2026-10-01T00:00:00.000Z',
      at: mid,
      crmPackageId: 'none',
      addons: {
        ai_pro: false,
        analytics_pro: false,
        call_intelligence: false,
        white_label: false,
      },
    })
    expect(quote.dueNowMinor).toBe((699_000 - 299_000) / 2)
    expect(quote.recurringMinor).toBe(699_000)
  })

  it('charges a new subscription up front', () => {
    expect(quoteNewSubscription('business', 'year').dueNowMinor).toBe(6_990_000)
    expect(quoteNewSubscription('enterprise', 'month').warnings).toContain(
      'billing.quote.enterpriseCustom',
    )
    expect(planPriceMinor('enterprise', 'month')).toBeNull()
  })

  it('replaces CRM packages instead of stacking them', () => {
    const quote = quoteCrmPackageChange(
      'plus3',
      'plus9',
      'month',
      '2026-09-01T00:00:00.000Z',
      '2026-10-01T00:00:00.000Z',
      new Date('2026-09-16T00:00:00.000Z'),
    )
    expect(quote.dueNowMinor).toBe((799_000 - 349_000) / 2)
    expect(quote.recurringMinor).toBe(799_000)
  })

  it('warns when a downgrade would exceed limits without deleting anything', () => {
    expect(
      downgradeWarnings({
        toPlan: 'business',
        users: 24,
        crmUsed: 1,
        crmPackageId: 'none',
        activeAutomations: 73,
      }),
    ).toEqual(['billing.warn.users', 'billing.warn.automations'])
  })
})

describe('AI usage', () => {
  it('warns at 70/90/100 and treats 100 as exhausted', () => {
    expect(aiUsageWarning(0, 1000)).toBeNull()
    expect(aiUsageWarning(700, 1000)).toBe(70)
    expect(aiUsageWarning(900, 1000)).toBe(90)
    expect(aiUsageWarning(1000, 1000)).toBe(100)
  })
})
