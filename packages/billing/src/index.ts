import {
  activePriceForPlan,
  CANONICAL_MONTHLY_PLAN_PRICES_RUB,
  PLAN_CODES,
  assertIntegrationSlotState,
  assertSubscriptionItemQuantity,
  type BillingPeriod,
  type IntegrationSlot,
  type Plan,
  type PlanPrice,
  type Subscription,
  type SubscriptionItem,
} from '@aera/domain'

export interface BillingRepository {
  listPlans(): Promise<Plan[]>
  listPlanPrices(): Promise<PlanPrice[]>
  getSubscription(workspaceId: string): Promise<Subscription | null>
  saveSubscription(subscription: Subscription): Promise<void>
  listSubscriptionItems(workspaceId: string): Promise<SubscriptionItem[]>
  saveSubscriptionItem(item: SubscriptionItem): Promise<void>
  listIntegrationSlots(workspaceId: string): Promise<IntegrationSlot[]>
  saveIntegrationSlot(slot: IntegrationSlot): Promise<void>
}

export type PricingCatalogEntry = {
  plan: Plan
  price: PlanPrice
}

export class BillingFoundationService {
  constructor(
    private readonly repo: BillingRepository,
    private readonly ids: { subscription: () => string; item?: () => string; slot?: () => string },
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

  async activatePaidSubscription(input: {
    workspaceId: string
    planId: string
    planPriceId: string
    providerCustomerId: string
    providerSubscriptionId: string
    currentPeriodStart: string
    currentPeriodEnd: string
    at: Date
  }): Promise<Subscription> {
    const current = await this.repo.getSubscription(input.workspaceId)
    const nowIso = input.at.toISOString()
    const next: Subscription = current
      ? {
          ...current,
          planId: input.planId,
          status: 'ACTIVE',
          currentPeriodStart: input.currentPeriodStart,
          currentPeriodEnd: input.currentPeriodEnd,
          cancelAtPeriodEnd: false,
          canceledAt: null,
          providerCustomerId: input.providerCustomerId,
          providerSubscriptionId: input.providerSubscriptionId,
          updatedAt: nowIso,
        }
      : {
          id: this.ids.subscription(),
          workspaceId: input.workspaceId,
          planId: input.planId,
          status: 'ACTIVE',
          currentPeriodStart: input.currentPeriodStart,
          currentPeriodEnd: input.currentPeriodEnd,
          trialStart: null,
          trialEnd: null,
          cancelAtPeriodEnd: false,
          canceledAt: null,
          providerCustomerId: input.providerCustomerId,
          providerSubscriptionId: input.providerSubscriptionId,
          createdAt: nowIso,
          updatedAt: nowIso,
        }
    await this.repo.saveSubscription(next)
    const items = await this.repo.listSubscriptionItems(input.workspaceId)
    const base = items.find((item) => item.type === 'BASE_PLAN')
    if (base) {
      await this.saveItem({
        ...base,
        planPriceId: input.planPriceId,
        quantity: 1,
        updatedAt: nowIso,
      })
    } else {
      if (!this.ids.item) throw new Error('Subscription item id generator is not configured')
      await this.saveItem({
        id: this.ids.item(),
        workspaceId: input.workspaceId,
        subscriptionId: next.id,
        type: 'BASE_PLAN',
        planPriceId: input.planPriceId,
        quantity: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
    }
    return next
  }

  async renewSubscription(input: {
    workspaceId: string
    providerSubscriptionId: string
    currentPeriodStart: string
    currentPeriodEnd: string
    at: Date
  }): Promise<Subscription> {
    const current = await this.requireSubscription(input.workspaceId)
    if (current.providerSubscriptionId !== input.providerSubscriptionId)
      throw new Error('Provider subscription does not match workspace subscription')
    const next: Subscription = {
      ...current,
      status: 'ACTIVE',
      currentPeriodStart: input.currentPeriodStart,
      currentPeriodEnd: input.currentPeriodEnd,
      canceledAt: null,
      updatedAt: input.at.toISOString(),
    }
    await this.repo.saveSubscription(next)
    return next
  }

  async markPastDue(input: {
    workspaceId: string
    providerSubscriptionId: string
    at: Date
  }): Promise<Subscription> {
    const current = await this.requireSubscription(input.workspaceId)
    if (current.providerSubscriptionId !== input.providerSubscriptionId)
      throw new Error('Provider subscription does not match workspace subscription')
    const next = { ...current, status: 'PAST_DUE' as const, updatedAt: input.at.toISOString() }
    await this.repo.saveSubscription(next)
    return next
  }

  async enterGracePeriod(workspaceId: string, at: Date): Promise<Subscription> {
    const current = await this.requireSubscription(workspaceId)
    if (current.status !== 'PAST_DUE' && current.status !== 'GRACE_PERIOD')
      throw new Error('Grace period requires a past-due subscription')
    const next = { ...current, status: 'GRACE_PERIOD' as const, updatedAt: at.toISOString() }
    await this.repo.saveSubscription(next)
    return next
  }

  async scheduleCancellation(workspaceId: string, at: Date): Promise<Subscription> {
    const current = await this.requireSubscription(workspaceId)
    if (current.status !== 'ACTIVE' && current.status !== 'PAST_DUE' && current.status !== 'GRACE_PERIOD')
      throw new Error('Only a live subscription can be canceled at period end')
    const next = { ...current, cancelAtPeriodEnd: true, updatedAt: at.toISOString() }
    await this.repo.saveSubscription(next)
    return next
  }

  async resumeSubscription(workspaceId: string, at: Date): Promise<Subscription> {
    const current = await this.requireSubscription(workspaceId)
    if (!current.cancelAtPeriodEnd) return current
    const next = { ...current, cancelAtPeriodEnd: false, canceledAt: null, updatedAt: at.toISOString() }
    await this.repo.saveSubscription(next)
    return next
  }

  async markCanceled(input: {
    workspaceId: string
    providerSubscriptionId: string
    at: Date
  }): Promise<Subscription> {
    const current = await this.requireSubscription(input.workspaceId)
    if (current.providerSubscriptionId !== input.providerSubscriptionId)
      throw new Error('Provider subscription does not match workspace subscription')
    const next: Subscription = {
      ...current,
      status: 'CANCELED',
      cancelAtPeriodEnd: false,
      canceledAt: input.at.toISOString(),
      updatedAt: input.at.toISOString(),
    }
    await this.repo.saveSubscription(next)
    return next
  }

  private async requireSubscription(workspaceId: string): Promise<Subscription> {
    const current = await this.repo.getSubscription(workspaceId)
    if (!current) throw new Error('Subscription not found')
    return current
  }

  async entitlementFacts(workspaceId: string): Promise<{
    planCode: Plan['code'] | null
    planPriceId: string | null
    crmSlotItemId: string | null
    extraCrmSlots: number
  }> {
    const [state, plans, prices] = await Promise.all([
      this.workspaceState(workspaceId),
      this.repo.listPlans(),
      this.repo.listPlanPrices(),
    ])
    const base = state.items.find((item) => item.type === 'BASE_PLAN')
    const crm = state.items.find((item) => item.type === 'CRM_SLOT')
    const price = base?.planPriceId
      ? prices.find((candidate) => candidate.id === base.planPriceId)
      : undefined
    const plan = price ? plans.find((candidate) => candidate.id === price.planId) : undefined
    return {
      planCode: plan?.code ?? null,
      planPriceId: price?.id ?? null,
      crmSlotItemId: crm?.id ?? null,
      extraCrmSlots: crm?.quantity ?? 0,
    }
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
    assertSubscriptionItemQuantity(item.type, item.quantity)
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
    assertSubscriptionItemQuantity(input.item.type, input.item.quantity)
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
  ) {}

  async listPlans(): Promise<Plan[]> {
    return structuredClone(this.plans)
  }

  async listPlanPrices(): Promise<PlanPrice[]> {
    return structuredClone(this.prices)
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
  return new MemoryBillingRepository(plans, prices)
}

export * from './payment'
