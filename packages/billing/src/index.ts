import {
  activeCrmAddonPrice,
  activePriceForPlan,
  CANONICAL_MONTHLY_CRM_ADDON_PRICES_RUB,
  CANONICAL_MONTHLY_PLAN_PRICES_RUB,
  CRM_ADDON_CODES,
  CRM_ADDON_EXTRA_SLOTS,
  PLAN_CODES,
  assertIntegrationSlotState,
  assertSubscriptionItemPricing,
  type BillingPeriod,
  type CrmAddonPrice,
  type CheckoutSelection,
  type IntegrationSlot,
  type Plan,
  type PlanPrice,
  type Subscription,
  type SubscriptionItem,
} from '@aera/domain'

export interface BillingRepository {
  listPlans(): Promise<Plan[]>
  listPlanPrices(): Promise<PlanPrice[]>
  listCrmAddonPrices(): Promise<CrmAddonPrice[]>
  getSubscription(workspaceId: string): Promise<Subscription | null>
  saveSubscription(subscription: Subscription): Promise<void>
  listSubscriptionItems(workspaceId: string): Promise<SubscriptionItem[]>
  saveSubscriptionItem(item: SubscriptionItem): Promise<void>
  listIntegrationSlots(workspaceId: string): Promise<IntegrationSlot[]>
  saveIntegrationSlot(slot: IntegrationSlot): Promise<void>
}

export class BillingCatalogError extends Error {
  constructor(readonly code: 'PLAN_UNAVAILABLE' | 'PRICE_UNAVAILABLE' | 'CRM_ADDON_UNAVAILABLE') {
    super(code)
    this.name = 'BillingCatalogError'
  }
}

export type CheckoutQuote = {
  plan: Plan
  planPrice: PlanPrice
  crmAddonPrice: CrmAddonPrice | null
  extraCrmSlots: number
  totalCrmSlots: number
  amountMinor: number
  currency: 'RUB'
  billingPeriod: BillingPeriod
}

export type PricingCatalogEntry = {
  plan: Plan
  price: PlanPrice
}

export class BillingFoundationService {
  constructor(
    private readonly repo: BillingRepository,
    private readonly ids: { subscription: () => string; slot?: () => string },
  ) {}

  async catalog(at: Date, period: BillingPeriod = 'MONTH'): Promise<PricingCatalogEntry[]> {
    const [plans, prices] = await Promise.all([this.repo.listPlans(), this.repo.listPlanPrices()])
    return plans
      .filter((plan) => plan.active)
      .sort((a, b) => PLAN_CODES.indexOf(a.code) - PLAN_CODES.indexOf(b.code))
      .map((plan) => {
        const price = activePriceForPlan(prices, plan.id, period, at)
        return price ? { plan, price } : null
      })
      .filter((entry): entry is PricingCatalogEntry => entry !== null)
  }

  async quoteCheckout(selection: CheckoutSelection, at: Date): Promise<CheckoutQuote> {
    const catalog = await this.catalog(at, selection.billingPeriod)
    const entry = catalog.find(({ plan }) => plan.code === selection.planCode)
    if (!entry) throw new BillingCatalogError('PLAN_UNAVAILABLE')

    const crmAddonPrice =
      selection.extraCrmSlots === 0
        ? null
        : activeCrmAddonPrice(
            await this.repo.listCrmAddonPrices(),
            selection.extraCrmSlots,
            selection.billingPeriod,
            at,
          )
    if (selection.extraCrmSlots > 0 && !crmAddonPrice)
      throw new BillingCatalogError('CRM_ADDON_UNAVAILABLE')

    return {
      plan: entry.plan,
      planPrice: entry.price,
      crmAddonPrice,
      extraCrmSlots: selection.extraCrmSlots,
      totalCrmSlots: 1 + selection.extraCrmSlots,
      amountMinor: entry.price.amountMinor + (crmAddonPrice?.amountMinor ?? 0),
      currency: 'RUB',
      billingPeriod: selection.billingPeriod,
    }
  }

  async crmAddonCatalog(
    at: Date,
    period: BillingPeriod = 'MONTH',
  ): Promise<CrmAddonPrice[]> {
    const prices = await this.repo.listCrmAddonPrices()
    return CRM_ADDON_CODES.flatMap((code) => {
      const price = activeCrmAddonPrice(prices, CRM_ADDON_EXTRA_SLOTS[code], period, at)
      return price ? [price] : []
    })
  }

  async ensureSubscription(workspaceId: string, at: Date): Promise<Subscription> {
    const current = await this.repo.getSubscription(workspaceId)
    if (current) return current

    const created: Subscription = {
      id: this.ids.subscription(),
      workspaceId,
      planId: null,
      status: 'NONE',
      currentPeriodStart: null,
      currentPeriodEnd: null,
      trialStart: null,
      trialEnd: null,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      providerCustomerId: null,
      providerSubscriptionId: null,
      providerStateUpdatedAt: null,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    }
    await this.repo.saveSubscription(created)
    const persisted = await this.repo.getSubscription(workspaceId)
    if (!persisted) throw new Error('Subscription was not persisted')
    return persisted
  }

  async syncTrialSubscription(input: {
    workspaceId: string
    trialStart: string
    trialEnd: string
    status: 'TRIALING' | 'EXPIRED'
    at: Date
  }): Promise<Subscription> {
    const current = await this.repo.getSubscription(input.workspaceId)
    if (current) {
      if (
        current.trialStart !== null &&
        (current.trialStart !== input.trialStart || current.trialEnd !== input.trialEnd)
      )
        throw new Error('Subscription trial mirror conflicts with canonical TrialGrant')
      if (current.status !== 'NONE' && current.status !== 'TRIALING') return current
      const mirrored: Subscription = {
        ...current,
        status: input.status,
        trialStart: input.trialStart,
        trialEnd: input.trialEnd,
        updatedAt: input.at.toISOString(),
      }
      await this.repo.saveSubscription(mirrored)
      return mirrored
    }

    const created: Subscription = {
      id: this.ids.subscription(),
      workspaceId: input.workspaceId,
      planId: null,
      status: input.status,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      trialStart: input.trialStart,
      trialEnd: input.trialEnd,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      providerCustomerId: null,
      providerSubscriptionId: null,
      providerStateUpdatedAt: null,
      createdAt: input.at.toISOString(),
      updatedAt: input.at.toISOString(),
    }
    await this.repo.saveSubscription(created)
    const persisted = await this.repo.getSubscription(input.workspaceId)
    if (!persisted) throw new Error('Subscription mirror was not persisted')
    if (persisted.trialStart !== input.trialStart || persisted.trialEnd !== input.trialEnd)
      throw new Error('Subscription trial mirror conflicts with canonical TrialGrant')
    return persisted
  }

  async applyPaidConfiguration(input: {
    workspaceId: string
    planId: string
    planPriceId: string
    crmAddonPriceId: string | null
    extraCrmSlots: number
    at: Date
  }) {
    const subscription = await this.repo.getSubscription(input.workspaceId)
    if (!subscription) throw new Error('Subscription does not exist for workspace')

    const [plans, prices, addonPrices] = await Promise.all([
      this.repo.listPlans(),
      this.repo.listPlanPrices(),
      this.repo.listCrmAddonPrices(),
    ])
    const plan = plans.find((candidate) => candidate.id === input.planId)
    const planPrice = prices.find((candidate) => candidate.id === input.planPriceId)
    if (!plan || !planPrice || planPrice.planId !== plan.id)
      throw new BillingCatalogError('PRICE_UNAVAILABLE')

    const totalCrmSlots = 1 + input.extraCrmSlots
    const addonPrice =
      input.crmAddonPriceId === null
        ? null
        : addonPrices.find((candidate) => candidate.id === input.crmAddonPriceId) ?? null
    if (
      (input.extraCrmSlots === 0 && addonPrice !== null) ||
      (input.extraCrmSlots > 0 &&
        (!addonPrice || addonPrice.extraSlots !== input.extraCrmSlots))
    )
      throw new BillingCatalogError('CRM_ADDON_UNAVAILABLE')

    const updated: Subscription = {
      ...subscription,
      planId: plan.id,
      updatedAt: input.at.toISOString(),
    }
    await this.repo.saveSubscription(updated)

    const baseItem: SubscriptionItem = {
      id: `subitem_${subscription.id}_base`,
      workspaceId: input.workspaceId,
      subscriptionId: subscription.id,
      type: 'BASE_PLAN',
      planPriceId: planPrice.id,
      addonPriceId: null,
      quantity: 1,
      createdAt: subscription.createdAt,
      updatedAt: input.at.toISOString(),
    }
    const crmItem: SubscriptionItem = {
      id: `subitem_${subscription.id}_crm`,
      workspaceId: input.workspaceId,
      subscriptionId: subscription.id,
      type: 'CRM_SLOT',
      planPriceId: null,
      addonPriceId: addonPrice?.id ?? null,
      quantity: totalCrmSlots,
      createdAt: subscription.createdAt,
      updatedAt: input.at.toISOString(),
    }

    await this.saveItem(baseItem)
    const slots = await this.reconcileCrmSlots({ item: crmItem, at: input.at })
    return { subscription: updated, plan, planPrice, addonPrice, baseItem, crmItem, slots }
  }

  async activatePaidSubscription(input: {
    workspaceId: string
    planId: string
    planPriceId: string
    crmAddonPriceId: string | null
    extraCrmSlots: number
    providerCustomerId: string | null
    providerSubscriptionId: string | null
    providerStateUpdatedAt: string
    currentPeriodStart: string
    currentPeriodEnd: string
    at: Date
  }) {
    const configured = await this.applyPaidConfiguration({
      workspaceId: input.workspaceId,
      planId: input.planId,
      planPriceId: input.planPriceId,
      crmAddonPriceId: input.crmAddonPriceId,
      extraCrmSlots: input.extraCrmSlots,
      at: input.at,
    })

    const updated: Subscription = {
      ...configured.subscription,
      status: 'ACTIVE',
      currentPeriodStart: input.currentPeriodStart,
      currentPeriodEnd: input.currentPeriodEnd,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      providerCustomerId:
        input.providerCustomerId ?? configured.subscription.providerCustomerId,
      providerSubscriptionId:
        input.providerSubscriptionId ?? configured.subscription.providerSubscriptionId,
      providerStateUpdatedAt: input.providerStateUpdatedAt,
      updatedAt: input.at.toISOString(),
    }
    await this.repo.saveSubscription(updated)
    return { ...configured, subscription: updated }
  }

  async paidConfiguration(workspaceId: string) {
    const state = await this.workspaceState(workspaceId)
    if (!state.subscription?.planId) return null
    const [plans, prices, addonPrices] = await Promise.all([
      this.repo.listPlans(),
      this.repo.listPlanPrices(),
      this.repo.listCrmAddonPrices(),
    ])
    const plan = plans.find((candidate) => candidate.id === state.subscription!.planId)
    const baseItem = state.items.find((item) => item.type === 'BASE_PLAN')
    const crmItem = state.items.find((item) => item.type === 'CRM_SLOT')
    const planPrice = baseItem?.planPriceId
      ? prices.find((candidate) => candidate.id === baseItem.planPriceId)
      : undefined
    const addonPrice = crmItem?.addonPriceId
      ? addonPrices.find((candidate) => candidate.id === crmItem.addonPriceId)
      : undefined
    if (!plan || !baseItem || !crmItem || !planPrice)
      throw new Error('Paid subscription configuration is incomplete')
    return {
      subscription: state.subscription,
      plan,
      planPrice,
      addonPrice,
      baseItem,
      crmItem,
      amountMinor: planPrice.amountMinor + (addonPrice?.amountMinor ?? 0),
      billingPeriod: planPrice.billingPeriod,
    }
  }

  async updateSubscriptionLifecycle(input: {
    workspaceId: string
    status: 'ACTIVE' | 'PAST_DUE' | 'GRACE_PERIOD' | 'CANCELED' | 'EXPIRED'
    currentPeriodStart?: string | null
    currentPeriodEnd?: string | null
    cancelAtPeriodEnd?: boolean
    canceledAt?: string | null
    providerStateUpdatedAt?: string | null
    at: Date
  }): Promise<Subscription> {
    const current = await this.repo.getSubscription(input.workspaceId)
    if (!current) throw new Error('Subscription does not exist for workspace')
    const next: Subscription = {
      ...current,
      status: input.status,
      ...(input.currentPeriodStart !== undefined
        ? { currentPeriodStart: input.currentPeriodStart }
        : {}),
      ...(input.currentPeriodEnd !== undefined ? { currentPeriodEnd: input.currentPeriodEnd } : {}),
      ...(input.cancelAtPeriodEnd !== undefined
        ? { cancelAtPeriodEnd: input.cancelAtPeriodEnd }
        : {}),
      ...(input.canceledAt !== undefined ? { canceledAt: input.canceledAt } : {}),
      ...(input.providerStateUpdatedAt !== undefined
        ? { providerStateUpdatedAt: input.providerStateUpdatedAt }
        : {}),
      updatedAt: input.at.toISOString(),
    }
    await this.repo.saveSubscription(next)
    return next
  }

  async workspaceState(workspaceId: string) {
    const [subscription, items, slots] = await Promise.all([
      this.repo.getSubscription(workspaceId),
      this.repo.listSubscriptionItems(workspaceId),
      this.repo.listIntegrationSlots(workspaceId),
    ])
    return { subscription, items, slots }
  }

  async saveItem(item: SubscriptionItem): Promise<void> {
    assertSubscriptionItemPricing(item)
    await this.repo.saveSubscriptionItem(item)
  }

  async saveSlot(slot: IntegrationSlot): Promise<void> {
    assertIntegrationSlotState(slot)
    await this.repo.saveIntegrationSlot(slot)
  }

  async reconcileCrmSlots(input: {
    item: SubscriptionItem
    at: Date
  }): Promise<IntegrationSlot[]> {
    if (input.item.type !== 'CRM_SLOT') throw new Error('Only CRM_SLOT items materialize slots')
    assertSubscriptionItemPricing(input.item)
    const all = await this.repo.listIntegrationSlots(input.item.workspaceId)
    const belonging = all.filter((slot) => slot.subscriptionItemId === input.item.id)
    const occupied = belonging.filter((slot) => slot.status === 'OCCUPIED')
    if (occupied.length > input.item.quantity)
      throw new Error('Cannot reduce CRM slot quantity below occupied integrations')

    await this.repo.saveSubscriptionItem(input.item)
    let enabled = belonging.filter((slot) => slot.status !== 'SUSPENDED')
    const suspended = belonging.filter((slot) => slot.status === 'SUSPENDED')

    while (enabled.length < input.item.quantity && suspended.length > 0) {
      const slot = suspended.shift()!
      const reactivated: IntegrationSlot = {
        ...slot,
        status: 'AVAILABLE',
        assignedIntegrationId: null,
        updatedAt: input.at.toISOString(),
      }
      await this.saveSlot(reactivated)
      enabled.push(reactivated)
    }

    while (enabled.length < input.item.quantity) {
      if (!this.ids.slot) throw new Error('Integration slot id generator is not configured')
      const created: IntegrationSlot = {
        id: this.ids.slot(),
        workspaceId: input.item.workspaceId,
        subscriptionItemId: input.item.id,
        status: 'AVAILABLE',
        assignedIntegrationId: null,
        createdAt: input.at.toISOString(),
        updatedAt: input.at.toISOString(),
      }
      await this.saveSlot(created)
      enabled.push(created)
    }

    if (enabled.length > input.item.quantity) {
      const removable = enabled
        .filter((slot) => slot.status === 'AVAILABLE')
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      let excess = enabled.length - input.item.quantity
      for (const slot of removable) {
        if (excess === 0) break
        await this.saveSlot({
          ...slot,
          status: 'SUSPENDED',
          assignedIntegrationId: null,
          updatedAt: input.at.toISOString(),
        })
        excess -= 1
      }
      if (excess > 0) throw new Error('Cannot suspend occupied CRM integration slots')
    }

    return this.repo.listIntegrationSlots(input.item.workspaceId)
  }
}

export type FakeBillingDraft = {
  providerCustomerId: string
  providerSubscriptionId: string
  state: 'PENDING'
}

/**
 * Phase 5 test adapter. It creates provider-shaped references only.
 * It intentionally has no "success" method: paid activation belongs to the payment/webhook phase.
 */
export class FakeBillingProvider {
  createDraft(workspaceId: string): FakeBillingDraft {
    return {
      providerCustomerId: `fake_customer_${workspaceId}`,
      providerSubscriptionId: `fake_subscription_${workspaceId}`,
      state: 'PENDING',
    }
  }
}

export class MemoryBillingRepository implements BillingRepository {
  private readonly subscriptions = new Map<string, Subscription>()
  private readonly items = new Map<string, SubscriptionItem>()
  private readonly slots = new Map<string, IntegrationSlot>()

  constructor(
    private readonly plans: Plan[],
    private readonly prices: PlanPrice[],
    private readonly addonPrices: CrmAddonPrice[] = [],
  ) {}

  async listPlans(): Promise<Plan[]> {
    return structuredClone(this.plans)
  }

  async listPlanPrices(): Promise<PlanPrice[]> {
    return structuredClone(this.prices)
  }

  async listCrmAddonPrices(): Promise<CrmAddonPrice[]> {
    return structuredClone(this.addonPrices)
  }

  async getSubscription(workspaceId: string): Promise<Subscription | null> {
    return structuredClone(this.subscriptions.get(workspaceId) ?? null)
  }

  async saveSubscription(subscription: Subscription): Promise<void> {
    this.subscriptions.set(subscription.workspaceId, structuredClone(subscription))
  }

  async listSubscriptionItems(workspaceId: string): Promise<SubscriptionItem[]> {
    return [...this.items.values()]
      .filter((item) => item.workspaceId === workspaceId)
      .map((item) => structuredClone(item))
  }

  async saveSubscriptionItem(item: SubscriptionItem): Promise<void> {
    this.items.set(item.id, structuredClone(item))
  }

  async listIntegrationSlots(workspaceId: string): Promise<IntegrationSlot[]> {
    return [...this.slots.values()]
      .filter((slot) => slot.workspaceId === workspaceId)
      .map((slot) => structuredClone(slot))
  }

  async saveIntegrationSlot(slot: IntegrationSlot): Promise<void> {
    this.slots.set(slot.id, structuredClone(slot))
  }
}

export function canonicalMemoryBillingRepository(): MemoryBillingRepository {
  const at = '2026-09-29T00:00:00.000Z'
  const plans: Plan[] = [
    { id: 'plan_start', code: 'START', name: 'Start', active: true, createdAt: at, updatedAt: at },
    {
      id: 'plan_business',
      code: 'BUSINESS',
      name: 'Business',
      active: true,
      createdAt: at,
      updatedAt: at,
    },
    { id: 'plan_pro', code: 'PRO', name: 'Pro', active: true, createdAt: at, updatedAt: at },
  ]
  const prices: PlanPrice[] = plans.map((plan) => ({
    id: `price_${plan.code.toLowerCase()}_rub_month_20260929`,
    planId: plan.id,
    currency: 'RUB',
    amountMinor: CANONICAL_MONTHLY_PLAN_PRICES_RUB[plan.code],
    billingPeriod: 'MONTH',
    activeFrom: at,
    activeUntil: null,
    createdAt: at,
  }))
  const addonPrices: CrmAddonPrice[] = CRM_ADDON_CODES.map((code) => ({
    id: `crm_addon_${code.toLowerCase()}_rub_month_20260929`,
    code,
    extraSlots: CRM_ADDON_EXTRA_SLOTS[code],
    currency: 'RUB',
    amountMinor: CANONICAL_MONTHLY_CRM_ADDON_PRICES_RUB[code],
    billingPeriod: 'MONTH',
    activeFrom: at,
    activeUntil: null,
    createdAt: at,
  }))
  return new MemoryBillingRepository(plans, prices, addonPrices)
}

export * from './provider'
export * from './payments'
