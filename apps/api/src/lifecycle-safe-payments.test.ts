import {
  BillingFoundationService,
  PaymentConflictError,
  canonicalMemoryBillingRepository,
  memoryPaymentRepository,
  type PaymentProvider,
} from '@aera/billing'
import type { Subscription } from '@aera/domain'
import { MemoryEntitlementRepository } from '@aera/entitlements'
import { describe, expect, it } from 'vitest'
import { LifecycleSafePaymentService } from './lifecycle-safe-payments'

const at = new Date('2026-10-05T14:30:00.000Z')

function activeCanceledSubscription(workspaceId: string): Subscription {
  return {
    id: `sub_${workspaceId}`,
    workspaceId,
    planId: 'plan_start',
    status: 'ACTIVE',
    currentPeriodStart: '2026-10-01T00:00:00.000Z',
    currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    trialStart: null,
    trialEnd: null,
    cancelAtPeriodEnd: true,
    canceledAt: null,
    providerCustomerId: `customer_${workspaceId}`,
    providerSubscriptionId: `provider_sub_${workspaceId}`,
    providerStateUpdatedAt: '2026-10-05T14:00:00.000Z',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-05T14:00:00.000Z',
  }
}

function provider(overrides: Partial<PaymentProvider> = {}): PaymentProvider {
  return {
    key: 'test',
    configured: true,
    createCheckout: async () => ({
      providerSessionId: 'checkout',
      redirectUrl: 'https://pay.invalid',
      expiresAt: null,
    }),
    changeSubscription: async () => ({ providerChangeId: 'change', effectiveAt: null }),
    scheduleCancellation: async () => undefined,
    resumeSubscription: async () => undefined,
    parseWebhook: async () => {
      throw new Error('unused')
    },
    ...overrides,
  }
}

function service(input: {
  paymentProvider: PaymentProvider
  workspaceActive: () => Promise<boolean>
  commitResumeIfActive: (input: {
    workspaceId: string
    subscriptionId: string
    at: string
  }) => Promise<Subscription | null>
}) {
  const billingRepo = canonicalMemoryBillingRepository()
  const billing = new BillingFoundationService(billingRepo, {
    subscription: () => 'unused',
    slot: () => 'unused',
  })
  const payments = new LifecycleSafePaymentService(
    billing,
    memoryPaymentRepository(),
    new MemoryEntitlementRepository(),
    input.paymentProvider,
    {
      checkout: () => 'checkout',
      payment: () => 'payment',
      paymentAttempt: () => 'attempt',
      subscriptionChange: () => 'change',
      webhook: () => 'webhook',
    },
    {},
    {
      workspaceActive: input.workspaceActive,
      commitResumeIfActive: input.commitResumeIfActive,
    },
  )
  return { billingRepo, payments }
}

describe('lifecycle-safe subscription resume', () => {
  it('never resumes the provider when workspace deletion wins the local lifecycle fence', async () => {
    const workspaceId = 'ws_resume_delete_race'
    let resumeCalls = 0
    let cancellationCalls = 0
    const paymentProvider = provider({
      resumeSubscription: async () => {
        resumeCalls += 1
      },
      scheduleCancellation: async () => {
        cancellationCalls += 1
      },
    })
    const { billingRepo, payments } = service({
      paymentProvider,
      workspaceActive: async () => true,
      commitResumeIfActive: async () => null,
    })
    await billingRepo.saveSubscription(activeCanceledSubscription(workspaceId))

    await expect(payments.resumeSubscription(workspaceId, at)).rejects.toMatchObject({
      code: 'WORKSPACE_INACTIVE',
    } satisfies Partial<PaymentConflictError>)
    expect(resumeCalls).toBe(0)
    expect(cancellationCalls).toBe(0)
    expect((await billingRepo.getSubscription(workspaceId))?.cancelAtPeriodEnd).toBe(true)
  })

  it('commits local resume before calling the provider while workspace remains active', async () => {
    const workspaceId = 'ws_resume_normal'
    let localCommitted = false
    let providerSawCommitted = false
    const paymentProvider = provider({
      resumeSubscription: async () => {
        providerSawCommitted = localCommitted
      },
    })
    const { billingRepo, payments } = service({
      paymentProvider,
      workspaceActive: async () => true,
      commitResumeIfActive: async ({ workspaceId: id, at: resumedAt }) => {
        const current = await billingRepo.getSubscription(id)
        if (!current) return null
        const resumed = { ...current, cancelAtPeriodEnd: false, updatedAt: resumedAt }
        await billingRepo.saveSubscription(resumed)
        localCommitted = true
        return resumed
      },
    })
    await billingRepo.saveSubscription(activeCanceledSubscription(workspaceId))

    const resumed = await payments.resumeSubscription(workspaceId, at)
    expect(resumed.cancelAtPeriodEnd).toBe(false)
    expect(providerSawCommitted).toBe(true)
  })

  it('restores cancellation when provider resume fails after the local reservation', async () => {
    const workspaceId = 'ws_resume_provider_failure'
    const paymentProvider = provider({
      resumeSubscription: async () => {
        throw new Error('provider unavailable')
      },
    })
    const { billingRepo, payments } = service({
      paymentProvider,
      workspaceActive: async () => true,
      commitResumeIfActive: async ({ workspaceId: id, at: resumedAt }) => {
        const current = await billingRepo.getSubscription(id)
        if (!current) return null
        const resumed = { ...current, cancelAtPeriodEnd: false, updatedAt: resumedAt }
        await billingRepo.saveSubscription(resumed)
        return resumed
      },
    })
    await billingRepo.saveSubscription(activeCanceledSubscription(workspaceId))

    await expect(payments.resumeSubscription(workspaceId, at)).rejects.toThrow('provider unavailable')
    expect((await billingRepo.getSubscription(workspaceId))?.cancelAtPeriodEnd).toBe(true)
  })
})
