import {
  activePriceForPlan,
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
    private readonly ids: { subscription: () => string },
  ) {}

  async catalog(at: Date, period: BillingPeriod = 'MONTH'): Promise<PricingCatalogEntry[]> {
    const [plans, prices] = await Promise.all([this.repo.listPlans(), this.repo.listPlanPrices()])
    return plans
      .filter((plan) => plan.active)
      .map((plan) => {
        const price = activePriceForPlan(prices, plan.id, period, at)
        return price ? { plan, price } : null
      })
      .filter((entry): entry is PricingCatalogEntry => entry !== null)
  }

  async ensureTrialSubscription(input: {
    workspaceId: string
    trialStart: string
    trialEnd: string
    at: Date
  }): Promise<Subscription> {
    const current = await this.repo.getSubscription(input.workspaceId)
    if (current) {
      if (
        current.trialStart !== null &&
        (current.trialStart !== input.trialStart || current.trialEnd !== input.trialEnd)
      )
        throw new Error('Subscription trial mirror conflicts with canonical TrialGrant')
      if (current.status !== 'NONE') return current
      const mirrored: Subscription = {
        ...current,
        status: 'TRIALING',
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
      status: 'TRIALING',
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
    return created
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
