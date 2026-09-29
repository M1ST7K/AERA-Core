import type {
  IntegrationSlot,
  Plan,
  PlanPrice,
  Subscription,
  SubscriptionItem,
} from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { BillingFoundationService, FakeBillingProvider, type BillingRepository } from './index'

function memoryRepo(): BillingRepository {
  const plans: Plan[] = [
    {
      id: 'plan_start',
      code: 'START',
      name: 'Start',
      active: true,
      createdAt: '2026-09-29T00:00:00.000Z',
      updatedAt: '2026-09-29T00:00:00.000Z',
    },
  ]
  const prices: PlanPrice[] = [
    {
      id: 'price_start',
      planId: 'plan_start',
      currency: 'RUB',
      amountMinor: 299_000,
      billingPeriod: 'MONTH',
      activeFrom: '2026-09-29T00:00:00.000Z',
      activeUntil: null,
      createdAt: '2026-09-29T00:00:00.000Z',
    },
  ]
  const subscriptions = new Map<string, Subscription>()
  const items = new Map<string, SubscriptionItem>()
  const slots = new Map<string, IntegrationSlot>()
  return {
    listPlans: async () => structuredClone(plans),
    listPlanPrices: async () => structuredClone(prices),
    getSubscription: async (workspaceId) => structuredClone(subscriptions.get(workspaceId) ?? null),
    saveSubscription: async (subscription) => {
      subscriptions.set(subscription.workspaceId, structuredClone(subscription))
    },
    listSubscriptionItems: async (workspaceId) =>
      [...items.values()].filter((item) => item.workspaceId === workspaceId).map(structuredClone),
    saveSubscriptionItem: async (item) => {
      items.set(item.id, structuredClone(item))
    },
    listIntegrationSlots: async (workspaceId) =>
      [...slots.values()].filter((slot) => slot.workspaceId === workspaceId).map(structuredClone),
    saveIntegrationSlot: async (slot) => {
      slots.set(slot.id, structuredClone(slot))
    },
  }
}

describe('billing foundation service', () => {
  it('returns server-owned active pricing', async () => {
    const service = new BillingFoundationService(memoryRepo(), { subscription: () => 'sub_1' })
    const catalog = await service.catalog(new Date('2026-09-29T12:00:00.000Z'))
    expect(catalog).toHaveLength(1)
    expect(catalog[0]?.price.amountMinor).toBe(299_000)
  })

  it('mirrors canonical trial timing idempotently without inventing a new trial', async () => {
    const service = new BillingFoundationService(memoryRepo(), { subscription: () => 'sub_1' })
    const input = {
      workspaceId: 'ws_1',
      trialStart: '2026-09-29T10:00:00.000Z',
      trialEnd: '2026-10-06T10:00:00.000Z',
      status: 'TRIALING' as const,
      at: new Date('2026-09-29T10:00:01.000Z'),
    }
    const first = await service.syncTrialSubscription(input)
    const second = await service.syncTrialSubscription({ ...input, at: new Date('2026-09-30') })
    expect(first.status).toBe('TRIALING')
    expect(second.id).toBe(first.id)
    expect(second.trialStart).toBe(input.trialStart)
    expect(second.trialEnd).toBe(input.trialEnd)
  })

  it('fails if billing tries to rewrite canonical TrialGrant timing', async () => {
    const service = new BillingFoundationService(memoryRepo(), { subscription: () => 'sub_1' })
    await service.syncTrialSubscription({
      workspaceId: 'ws_1',
      trialStart: '2026-09-29T10:00:00.000Z',
      trialEnd: '2026-10-06T10:00:00.000Z',
      status: 'TRIALING',
      at: new Date('2026-09-29T10:00:01.000Z'),
    })
    await expect(
      service.syncTrialSubscription({
        workspaceId: 'ws_1',
        trialStart: '2026-09-30T10:00:00.000Z',
        trialEnd: '2026-10-07T10:00:00.000Z',
        status: 'TRIALING',
        at: new Date('2026-09-30T10:00:01.000Z'),
      }),
    ).rejects.toThrow(/canonical TrialGrant/)
  })

  it('fake provider cannot claim payment success', () => {
    const draft = new FakeBillingProvider().createDraft('ws_1')
    expect(draft).toEqual({
      providerCustomerId: 'fake_customer_ws_1',
      providerSubscriptionId: 'fake_subscription_ws_1',
      state: 'PENDING',
    })
    expect('succeed' in new FakeBillingProvider()).toBe(false)
  })
})
