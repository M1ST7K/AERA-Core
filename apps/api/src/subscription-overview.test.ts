import type { AuthSessionDto } from '@aera/contracts'
import type { BillingReader } from '@aera/domain'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const NOW = new Date('2026-10-16T08:30:00.000Z')
const overview = {
  plan: { code: 'BUSINESS' as const, name: 'Business' },
  status: 'ACTIVE' as const,
  currentPeriodStart: '2026-10-01T00:00:00.000Z',
  currentPeriodEnd: '2026-11-01T00:00:00.000Z',
  trialStart: null,
  trialEnd: null,
  cancelAtPeriodEnd: false,
  canceledAt: null,
  basePrice: { amountMinor: 699_000, currency: 'RUB' as const, billingPeriod: 'MONTH' as const },
  integrationSlotQuantity: 2,
  aiRequestPackQuantity: 1,
}

let subscriptionOverview: typeof overview | null = overview
const reader = {
  getSubscriptionAccess: vi.fn(async (workspaceId: string) => ({
    workspaceId,
    status: 'ACTIVE' as const,
    currentPeriodEnd: overview.currentPeriodEnd,
  })),
  getSubscriptionOverview: vi.fn(async () => subscriptionOverview),
}

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let ownerAuthorization: string

async function subscriptionRequest(authorization: string, app = ctx.app) {
  return app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/billing/subscription`, {
    headers: { authorization },
  })
}

beforeEach(async () => {
  vi.clearAllMocks()
  subscriptionOverview = overview
  ctx = await bootstrapDemoApi({ now: () => NOW, billingReader: reader })
  const response = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  const session = (await response.json()) as AuthSessionDto
  ownerAuthorization = `Bearer ${session.accessToken}`
})

describe('account subscription projection', () => {
  it('returns the safe current subscription and canonical workspace limits', async () => {
    const response = await subscriptionRequest(ownerAuthorization)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({
      workspaceId: DEMO_WORKSPACE_ID,
      subscription: overview,
      limits: {
        maxBusinessConnections: 3,
        maxUsers: 5,
        maxLocations: 3,
        historyDays: 90,
        aiEnabled: false,
        advancedInsights: false,
        exportEnabled: false,
      },
      aiRequests: null,
      checkout: null,
      paymentsEnabled: false,
    })
    expect(JSON.stringify(body)).not.toContain('providerCustomerId')
    expect(JSON.stringify(body)).not.toContain('providerSubscriptionId')
    expect(reader.getSubscriptionOverview).toHaveBeenCalledWith(DEMO_WORKSPACE_ID)
  })

  it('reports AI request usage of the current period when metering is configured', async () => {
    const usage = {
      limit: 2_000,
      used: 17,
      remaining: 1_983,
      periodStart: '2026-10-01T00:00:00.000Z',
      periodEnd: '2026-11-01T00:00:00.000Z',
    }
    const aiRequests = { getUsage: vi.fn(async () => usage), consume: vi.fn() }
    const metered = await bootstrapDemoApi({ now: () => NOW, billingReader: reader, aiRequests })
    const session = (await (
      await metered.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const response = await subscriptionRequest(`Bearer ${session.accessToken}`, metered.app)
    expect(response.status).toBe(200)
    expect((await response.json()).aiRequests).toEqual(usage)
    expect(aiRequests.getUsage).toHaveBeenCalledWith(DEMO_WORKSPACE_ID, NOW)
    expect(aiRequests.consume).not.toHaveBeenCalled()
  })

  it('allows admin and member roles to read subscription state via workspace.read', async () => {
    for (const role of ['admin', 'member'] as const) {
      const userId = `user_subscription_${role}`
      await ctx.runtime.store.addMembership({ workspaceId: DEMO_WORKSPACE_ID, userId, role })
      const session = await ctx.auth.issueSession(userId, 'test')
      const response = await subscriptionRequest(`Bearer ${session.accessToken}`)
      expect(response.status).toBe(200)
      expect((await response.json()).subscription.plan.code).toBe('BUSINESS')
    }
  })

  it('returns null instead of inventing a plan when no subscription exists', async () => {
    subscriptionOverview = null
    const response = await subscriptionRequest(ownerAuthorization)
    expect(response.status).toBe(200)
    expect((await response.json()).subscription).toBeNull()
  })

  it('fails closed when the detailed billing reader is not composed', async () => {
    const accessOnlyReader: BillingReader = {
      getSubscriptionAccess: async (workspaceId) => ({
        workspaceId,
        status: 'ACTIVE',
        currentPeriodEnd: overview.currentPeriodEnd,
      }),
    }
    const withoutOverview = await bootstrapDemoApi({
      now: () => NOW,
      billingReader: accessOnlyReader,
    })
    const sessionResponse = await withoutOverview.app.request('/v1/auth/demo-session', {
      method: 'POST',
    })
    const session = (await sessionResponse.json()) as AuthSessionDto
    const response = await subscriptionRequest(`Bearer ${session.accessToken}`, withoutOverview.app)
    expect(response.status).toBe(503)
    expect((await response.json()).error.code).toBe('BILLING_SUBSCRIPTION_UNAVAILABLE')
  })
})
