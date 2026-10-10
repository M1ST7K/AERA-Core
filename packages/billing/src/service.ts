import {
  ADDON_CATALOG,
  AI_PACKAGE_CATALOG,
  SETUP_SERVICE_CATALOG,
  addDays,
  applyPeriodRollover,
  canPurchaseAddon,
  downgradeWarnings,
  effectiveEntitlements,
  emptyBillingAccount,
  nextPeriodEnd,
  publicCatalog,
  quoteCrmPackageChange,
  quoteNewSubscription,
  quoteUpgrade,
  type BillingAccount,
  type BillingQuote,
  type PlanId,
} from '@aera/domain'
import {
  BillingProviderUnconfiguredError,
  type BillingEvent,
  type BillingInvoice,
  type BillingProvider,
  type BillingRepository,
  type BillingUsage,
  type CheckoutKind,
  type CheckoutSession,
  type ProviderEvent,
  type ProviderWebhook,
} from './provider'

export class BillingConflictError extends Error {
  readonly code = 'BILLING_CONFLICT'
  constructor(readonly messageKey: string) {
    super(messageKey)
    this.name = 'BillingConflictError'
  }
}

export class BillingForbiddenError extends Error {
  readonly code = 'BILLING_FORBIDDEN'
  constructor() {
    super('billing.forbidden')
    this.name = 'BillingForbiddenError'
  }
}

export type UsageSnapshot = BillingUsage & { warning: 70 | 90 | 100 | null; limit: number }

export class BillingService {
  constructor(
    private readonly repo: BillingRepository,
    private readonly provider: BillingProvider,
    private readonly ids: { event: () => string; invoice: () => string },
  ) {}

  catalog() {
    return publicCatalog()
  }

  get configured(): boolean {
    return this.provider.configured
  }

  async getAccount(workspaceId: string, at: Date): Promise<BillingAccount | null> {
    const stored = await this.repo.getAccount(workspaceId)
    if (!stored) return null
    const live = applyPeriodRollover(stored, at)
    if (live !== stored && live.status !== stored.status) await this.repo.saveAccount(live)
    else if (live.planId !== stored.planId) await this.repo.saveAccount(live)
    return live
  }

  async startTrial(workspaceId: string, actorId: string, at: Date, retentionDays?: number) {
    if (await this.repo.getAccount(workspaceId))
      throw new BillingConflictError('billing.alreadyStarted')
    const account = emptyBillingAccount(workspaceId, at, retentionDays)
    await this.repo.saveAccount(account)
    await this.event(workspaceId, 'trial_started', actorId, at, {
      retentionDays: account.retentionDays,
    })
    return account
  }

  async overview(
    workspaceId: string,
    at: Date,
    usageContext: { users: number; crmUsed: number; activeAutomations: number },
  ) {
    const account = await this.getAccount(workspaceId, at)
    if (!account) return null
    const entitlements = effectiveEntitlements(account, at)
    const usage = await this.currentUsage(account, at)
    return {
      account,
      entitlements,
      usage,
      usageContext,
      invoices: await this.repo.listInvoices(workspaceId),
    }
  }

  async preview(
    workspaceId: string,
    request: CheckoutKind,
    at: Date,
    _usageContext: {
      users: number
      crmUsed: number
      activeAutomations: number
    },
  ): Promise<BillingQuote> {
    const account = await this.requireAccount(workspaceId, at)
    void _usageContext
    return this.quote(account, request, at)
  }

  async checkout(
    workspaceId: string,
    request: CheckoutKind,
    at: Date,
    urls: { successUrl: string; cancelUrl: string },
    usageContext: { users: number; crmUsed: number; activeAutomations: number },
  ): Promise<CheckoutSession> {
    const account = await this.requireAccount(workspaceId, at)
    this.assertMutable(account, request)
    void usageContext
    if (!this.provider.configured) throw new BillingProviderUnconfiguredError()
    const quote = this.quote(account, request, at)
    if (quote.warnings.includes('billing.quote.enterpriseCustom'))
      throw new BillingConflictError('billing.quote.enterpriseCustom')
    return this.provider.createCheckout({
      workspaceId,
      request,
      quote,
      successUrl: urls.successUrl,
      cancelUrl: urls.cancelUrl,
    })
  }

  async scheduleCancel(workspaceId: string, actorId: string, at: Date) {
    const account = await this.requireAccount(workspaceId, at)
    if (account.exempt) throw new BillingConflictError('billing.demoExempt')
    if (
      account.status !== 'active' &&
      account.status !== 'past_due' &&
      account.status !== 'canceling'
    )
      throw new BillingConflictError('billing.cannotCancel')
    const next = { ...account, status: 'canceling' as const, cancelAtPeriodEnd: true }
    await this.repo.saveAccount(next)
    await this.event(workspaceId, 'cancellation_scheduled', actorId, at, {
      until: next.currentPeriodEnd,
    })
    return next
  }

  async reactivate(workspaceId: string, actorId: string, at: Date) {
    const account = await this.requireAccount(workspaceId, at)
    if (account.status !== 'canceling') throw new BillingConflictError('billing.cannotReactivate')
    const next = { ...account, status: 'active' as const, cancelAtPeriodEnd: false }
    await this.repo.saveAccount(next)
    await this.event(workspaceId, 'reactivated', actorId, at, {})
    return next
  }

  async scheduleDowngrade(
    workspaceId: string,
    actorId: string,
    planId: PlanId,
    at: Date,
    usageContext: { users: number; crmUsed: number; activeAutomations: number },
  ) {
    const account = await this.requireAccount(workspaceId, at)
    if (!account.planId || account.status !== 'active')
      throw new BillingConflictError('billing.cannotDowngrade')
    if (rank(planId) >= rank(account.planId))
      throw new BillingConflictError('billing.notADowngrade')
    const warnings = downgradeWarnings({
      toPlan: planId,
      users: usageContext.users,
      crmUsed: usageContext.crmUsed,
      crmPackageId: account.crmPackageId,
      activeAutomations: usageContext.activeAutomations,
    })
    const next = {
      ...account,
      scheduledPlanId: planId,
      scheduledInterval: account.interval,
    }
    await this.repo.saveAccount(next)
    await this.event(workspaceId, 'downgrade_scheduled', actorId, at, {
      planId,
      warnings: warnings.join(','),
    })
    return { account: next, warnings }
  }

  async consumeAiActions(workspaceId: string, amount: number, at: Date): Promise<boolean> {
    const account = await this.getAccount(workspaceId, at)
    if (!account) return true
    const entitlements = effectiveEntitlements(account, at)
    if (!entitlements.aiActionsAllowed) return false
    const usage = await this.currentUsage(account, at)
    if (usage.aiActionsUsed + amount > entitlements.maxAiActions) return false
    await this.repo.saveUsage({ ...usage, aiActionsUsed: usage.aiActionsUsed + amount })
    return true
  }

  async handleWebhook(webhook: ProviderWebhook, at: Date): Promise<void> {
    const event = await this.provider.parseWebhook(webhook)
    const inserted = await this.repo.appendEvent({
      id: event.id,
      workspaceId: event.workspaceId,
      type: webhookType(event),
      at: at.toISOString(),
      actorId: null,
      providerEventId: event.id,
      details: { type: event.type },
    })
    if (!inserted) return
    if (event.type === 'checkout.completed') await this.applyCheckout(event, at)
    if (event.type === 'invoice.paid') {
      if (event.invoice) await this.repo.saveInvoice(event.invoice)
      const account = await this.requireAccount(event.workspaceId, at)
      if (account.status === 'past_due') {
        await this.repo.saveAccount({ ...account, status: 'active', pastDueSince: null })
        await this.event(event.workspaceId, 'payment_recovered', null, at, {})
      }
    }
    if (event.type === 'invoice.payment_failed') {
      const account = await this.requireAccount(event.workspaceId, at)
      await this.repo.saveAccount({
        ...account,
        status: 'past_due',
        pastDueSince: account.pastDueSince ?? event.at,
      })
      await this.event(event.workspaceId, 'payment_failed', null, at, {})
    }
    if (event.type === 'subscription.canceled') {
      const account = await this.requireAccount(event.workspaceId, at)
      await this.repo.saveAccount({ ...account, status: 'canceled', cancelAtPeriodEnd: false })
    }
  }

  private async applyCheckout(
    event: Extract<ProviderEvent, { type: 'checkout.completed' }>,
    at: Date,
  ) {
    const account = await this.requireAccount(event.workspaceId, at)
    const request = event.request
    let next = {
      ...account,
      providerCustomerId: event.customerId,
      providerSubscriptionId: event.subscriptionId ?? account.providerSubscriptionId,
    }
    if (request.kind === 'subscribe') {
      next = {
        ...next,
        status: 'active',
        planId: request.planId,
        interval: request.interval,
        trialStartedAt: account.trialStartedAt,
        trialEndsAt: account.trialEndsAt,
        currentPeriodStart: at.toISOString(),
        currentPeriodEnd: nextPeriodEnd(at.toISOString(), request.interval),
        extraAiActions: 0,
      }
      await this.event(event.workspaceId, 'subscription_started', null, at, {
        planId: request.planId,
      })
    }
    if (request.kind === 'upgrade') {
      next = { ...next, status: 'active', planId: request.planId, scheduledPlanId: null }
      await this.event(event.workspaceId, 'plan_changed', null, at, { planId: request.planId })
    }
    if (request.kind === 'addon') {
      next = { ...next, addons: { ...next.addons, [request.addonId]: request.enabled } }
      await this.event(event.workspaceId, 'addon_changed', null, at, {
        addonId: request.addonId,
        enabled: request.enabled,
      })
    }
    if (request.kind === 'crm_package') {
      next = { ...next, crmPackageId: request.packageId }
      await this.event(event.workspaceId, 'crm_package_changed', null, at, {
        packageId: request.packageId,
      })
    }
    if (request.kind === 'ai_pack') {
      next = {
        ...next,
        extraAiActions: next.extraAiActions + AI_PACKAGE_CATALOG[request.packageId].actions,
      }
      await this.event(event.workspaceId, 'ai_pack_purchased', null, at, {
        packageId: request.packageId,
      })
    }
    await this.repo.saveAccount(next)
    if (event.invoice) await this.repo.saveInvoice(event.invoice)
  }

  private quote(account: BillingAccount, request: CheckoutKind, at: Date): BillingQuote {
    if (request.kind === 'subscribe') return quoteNewSubscription(request.planId, request.interval)
    if (request.kind === 'upgrade') {
      if (
        !account.planId ||
        !account.interval ||
        !account.currentPeriodStart ||
        !account.currentPeriodEnd
      )
        throw new BillingConflictError('billing.noPaidPlan')
      if (rank(request.planId) <= rank(account.planId))
        throw new BillingConflictError('billing.notAnUpgrade')
      return quoteUpgrade({
        fromPlan: account.planId,
        toPlan: request.planId,
        interval: account.interval,
        periodStart: account.currentPeriodStart,
        periodEnd: account.currentPeriodEnd,
        at,
        crmPackageId: account.crmPackageId,
        addons: account.addons,
      })
    }
    if (request.kind === 'crm_package') {
      if (!account.interval || !account.currentPeriodStart || !account.currentPeriodEnd)
        throw new BillingConflictError('billing.noPaidPlan')
      return quoteCrmPackageChange(
        account.crmPackageId,
        request.packageId,
        account.interval,
        account.currentPeriodStart,
        account.currentPeriodEnd,
        at,
      )
    }
    if (request.kind === 'addon') {
      if (!account.planId || !account.interval) throw new BillingConflictError('billing.noPaidPlan')
      if (request.enabled && !canPurchaseAddon(account.planId, request.addonId))
        throw new BillingConflictError('billing.addonNotAvailable')
      const amount =
        account.interval === 'year'
          ? ADDON_CATALOG[request.addonId].yearlyMinor
          : ADDON_CATALOG[request.addonId].monthlyMinor
      return {
        currency: 'RUB',
        dueNowMinor: request.enabled ? amount : 0,
        recurringMinor: request.enabled ? amount : 0,
        interval: account.interval,
        lines: [{ code: request.addonId, amountMinor: request.enabled ? amount : 0 }],
        warnings: [],
      }
    }
    if (request.kind === 'ai_pack') {
      const pack = AI_PACKAGE_CATALOG[request.packageId]
      return {
        currency: 'RUB',
        dueNowMinor: pack.priceMinor,
        recurringMinor: 0,
        interval: null,
        lines: [{ code: pack.id, amountMinor: pack.priceMinor }],
        warnings: [],
      }
    }
    const service = SETUP_SERVICE_CATALOG[request.serviceId]
    return {
      currency: 'RUB',
      dueNowMinor: service.priceMinor ?? 0,
      recurringMinor: 0,
      interval: null,
      lines: [{ code: request.serviceId, amountMinor: service.priceMinor ?? 0 }],
      warnings: service.priceMinor === null ? ['billing.quote.enterpriseCustom'] : [],
    }
  }

  private assertMutable(account: BillingAccount, request: CheckoutKind) {
    if (account.exempt) throw new BillingConflictError('billing.demoExempt')
    if (request.kind === 'subscribe' && account.status === 'active')
      throw new BillingConflictError('billing.alreadySubscribed')
    if (
      request.kind === 'upgrade' &&
      account.status !== 'active' &&
      account.status !== 'trialing' &&
      account.status !== 'paused'
    )
      throw new BillingConflictError('billing.cannotUpgrade')
  }

  private async requireAccount(workspaceId: string, at: Date) {
    const account = await this.getAccount(workspaceId, at)
    if (!account) throw new BillingConflictError('billing.notStarted')
    return account
  }

  private async currentUsage(account: BillingAccount, at: Date): Promise<BillingUsage> {
    const periodStart = account.currentPeriodStart ?? at.toISOString()
    const existing = await this.repo.getUsage(account.workspaceId, periodStart)
    if (existing) return existing
    const periodEnd = account.currentPeriodEnd ?? addDays(periodStart, 30)
    const usage: BillingUsage = {
      workspaceId: account.workspaceId,
      periodStart,
      periodEnd,
      aiActionsUsed: 0,
      automationExecutionsUsed: 0,
    }
    await this.repo.saveUsage(usage)
    return usage
  }

  private async event(
    workspaceId: string,
    type: BillingEvent['type'],
    actorId: string | null,
    at: Date,
    details: BillingEvent['details'],
  ) {
    await this.repo.appendEvent({
      id: this.ids.event(),
      workspaceId,
      type,
      at: at.toISOString(),
      actorId,
      providerEventId: null,
      details,
    })
  }
}

function rank(plan: PlanId): number {
  return { start: 1, business: 2, pro: 3, enterprise: 4 }[plan]
}

function webhookType(event: ProviderEvent): BillingEvent['type'] {
  if (event.type === 'checkout.completed') return 'subscription_started'
  if (event.type === 'invoice.paid') return 'payment_recovered'
  if (event.type === 'invoice.payment_failed') return 'payment_failed'
  return 'cancellation_scheduled'
}

export function memoryBillingRepository(): BillingRepository {
  const accounts = new Map<string, BillingAccount>()
  const usage = new Map<string, BillingUsage>()
  const invoices = new Map<string, BillingInvoice[]>()
  const events: BillingEvent[] = []
  return {
    async getAccount(workspaceId) {
      return accounts.get(workspaceId) ?? null
    },
    async saveAccount(account) {
      accounts.set(account.workspaceId, structuredClone(account))
    },
    async getUsage(workspaceId, periodStart) {
      return usage.get(`${workspaceId}:${periodStart}`) ?? null
    },
    async saveUsage(row) {
      usage.set(`${row.workspaceId}:${row.periodStart}`, structuredClone(row))
    },
    async listInvoices(workspaceId) {
      return invoices.get(workspaceId) ?? []
    },
    async saveInvoice(invoice) {
      const list = invoices.get(invoice.workspaceId) ?? []
      invoices.set(invoice.workspaceId, [
        ...list.filter((i) => i.id !== invoice.id),
        structuredClone(invoice),
      ])
    },
    async appendEvent(event) {
      if (event.providerEventId && events.some((e) => e.providerEventId === event.providerEventId))
        return false
      events.push(structuredClone(event))
      return true
    },
    async getEventByProviderId(providerEventId) {
      return events.find((e) => e.providerEventId === providerEventId) ?? null
    },
  }
}
