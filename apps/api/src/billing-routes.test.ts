import type { AuthSessionDto } from '@aera/contracts'
import { BillingLifecycleStoreError } from '@aera/db'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  BillingPaymentService,
  type BillingPaymentProvider,
  type BillingPaymentStore,
} from './billing-payments'
import type { BillingLifecycleStore } from './billing-routes'
import { bootstrapDemoApi } from './bootstrap'
import type { YooKassaPayment } from './yookassa'

const NOW = new Date('2026-10-11T22:00:00.000Z')
const checkoutId = 'chk_route'
const providerPaymentId = 'provider_route'

const payment = (overrides: Partial<YooKassaPayment> = {}): YooKassaPayment => ({
  id: providerPaymentId,
  status: 'pending',
  paid: false,
  amountMinor: 299_000,
  currency: 'RUB',
  createdAt: NOW.toISOString(),
  capturedAt: null,
  confirmationUrl: 'https://yookassa.test/confirm',
  metadata: {
    checkout_attempt_id: checkoutId,
    workspace_id: DEMO_WORKSPACE_ID,
    plan_code: 'START',
  },
  cancellationReason: null,
  ...overrides,
})

const localPayment = () => ({
  id: 'pay_route',
  workspaceId: DEMO_WORKSPACE_ID,
  subscriptionId: 'sub_route',
  checkoutAttemptId: checkoutId,
  provider: 'YOOKASSA' as const,
  providerPaymentId,
  status: 'PENDING' as const,
  amountMinor: 299_000,
  currency: 'RUB' as const,
  refundedAmountMinor: 0,
  paidAt: null,
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
})

const lifecycleSubscription = (cancelAtPeriodEnd: boolean) => ({
  id: 'sub_route',
  workspaceId: DEMO_WORKSPACE_ID,
  planId: 'plan_start',
  status: 'ACTIVE' as const,
  currentPeriodStart: '2026-10-01T00:00:00.000Z',
  currentPeriodEnd: '2026-11-01T00:00:00.000Z',
  trialStart: null,
  trialEnd: null,
  cancelAtPeriodEnd,
  canceledAt: null,
  provider: 'YOOKASSA' as const,
  providerCustomerId: null,
  providerSubscriptionId: null,
  providerStateUpdatedAt: NOW.toISOString(),
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: NOW.toISOString(),
})

const billingStore: BillingPaymentStore = {
  createOrReuseCheckout: vi.fn(async (input) => ({
    checkout: {
      id: checkoutId,
      workspaceId: input.workspaceId,
      subscriptionId: 'sub_route',
      provider: 'YOOKASSA' as const,
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: 'route-fingerprint',
      status: 'CREATED' as const,
      planPriceId: 'price_start',
      integrationSlotPriceId: null,
      integrationSlotQuantity: 0,
      aiRequestPackPriceId: null,
      aiRequestPackQuantity: 0,
      amountMinor: 299_000,
      currency: 'RUB' as const,
      providerCheckoutId: null,
      providerConfirmationUrl: null,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    },
    subscription: {
      id: 'sub_route',
      workspaceId: input.workspaceId,
      planId: null,
      status: 'NONE' as const,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      trialStart: null,
      trialEnd: null,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      provider: null,
      providerCustomerId: null,
      providerSubscriptionId: null,
      providerStateUpdatedAt: null,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    },
    planCode: input.planCode,
    billingPeriod: input.billingPeriod ?? 'MONTH',
  })),
  attachProviderPayment: vi.fn(async () => localPayment()),
  findPaymentByProviderId: vi.fn(async (_provider, id) =>
    id === providerPaymentId ? localPayment() : undefined,
  ),
  journalWebhook: vi.fn(async (input) => ({
    created: true,
    event: {
      id: 'wev_route',
      provider: input.provider ?? 'YOOKASSA',
      providerEventId: input.providerEventId,
      payloadHash: input.payloadHash,
      payload: input.payload,
      status: 'RECEIVED' as const,
      eventType: input.eventType,
      occurredAt: input.occurredAt.toISOString(),
      processedAt: null,
      failureCode: null,
      createdAt: input.occurredAt.toISOString(),
      updatedAt: input.occurredAt.toISOString(),
    },
  })),
  markWebhookProcessed: vi.fn(async () => undefined),
  markWebhookFailed: vi.fn(async () => undefined),
  applyVerifiedProviderPayment: vi.fn(async () => ({
    ...localPayment(),
    status: 'SUCCEEDED' as const,
    paidAt: NOW.toISOString(),
  })),
}

const lifecycle: BillingLifecycleStore = {
  scheduleCancellation: vi.fn(async () => lifecycleSubscription(true)),
  resumeCancellation: vi.fn(async () => lifecycleSubscription(false)),
}

const getPayment = vi.fn(async (id: string) =>
  payment({ id, status: 'succeeded', paid: true, capturedAt: NOW.toISOString() }),
)
const provider: BillingPaymentProvider = {
  createPayment: vi.fn(async () => payment()),
  getPayment,
}
const billing = new BillingPaymentService(billingStore, provider, () => NOW)

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let ownerAuthorization: string

async function checkoutRequest(authorization: string, idempotencyKey: string) {
  return ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/billing/checkout`, {
    method: 'POST',
    headers: {
      authorization,
      'content-type': 'application/json',
      'x-aera-idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({ planCode: 'START', integrationSlotQuantity: 0 }),
  })
}

async function lifecycleRequest(authorization: string, action: 'cancel' | 'resume', app = ctx.app) {
  return app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/billing/subscription/${action}`, {
    method: 'POST',
    headers: { authorization },
  })
}

beforeAll(async () => {
  ctx = await bootstrapDemoApi({ now: () => NOW, billing, billingLifecycle: lifecycle })
  const response = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  const session = (await response.json()) as AuthSessionDto
  ownerAuthorization = `Bearer ${session.accessToken}`
})

describe('billing HTTP authority boundary', () => {
  it('allows only the owner billing.manage permission to create legacy checkout in demo compatibility mode', async () => {
    const owner = await checkoutRequest(ownerAuthorization, 'route-owner')
    expect(owner.status).toBe(201)
    expect(await owner.json()).toMatchObject({
      checkoutId,
      providerPaymentId,
      amountMinor: 299_000,
      currency: 'RUB',
    })

    for (const role of ['admin', 'member'] as const) {
      const userId = `user_billing_${role}`
      const session = await ctx.auth.issueSession(userId, 'test')
      await ctx.runtime.store.addMembership({
        workspaceId: DEMO_WORKSPACE_ID,
        userId,
        role,
      })
      const response = await checkoutRequest(`Bearer ${session.accessToken}`, `route-${role}`)
      expect(response.status).toBe(403)
    }
  })

  it('passes historical extra CRMs and AI packs to legacy checkout within the plan limit', async () => {
    const request = (key: string, body: Record<string, unknown>) =>
      ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/billing/checkout`, {
        method: 'POST',
        headers: {
          authorization: ownerAuthorization,
          'content-type': 'application/json',
          'x-aera-idempotency-key': key,
        },
        body: JSON.stringify({ planCode: 'START', ...body }),
      })

    vi.mocked(billingStore.createOrReuseCheckout).mockClear()
    const ok = await request('route-addons', {
      integrationSlotQuantity: 1,
      aiRequestPackQuantity: 1,
    })
    expect(ok.status).toBe(201)
    expect(billingStore.createOrReuseCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        planCode: 'START',
        integrationSlotQuantity: 1,
        aiRequestPackQuantity: 1,
      }),
    )

    const tooManyPacks = await request('route-ai-1000', { aiRequestPackQuantity: 1_000 })
    expect(tooManyPacks.status).toBe(400)
    expect(JSON.stringify(await tooManyPacks.json())).toContain('aiRequestPackQuantity')
    const fractional = await request('route-crm-half', { integrationSlotQuantity: 1.5 })
    expect(fractional.status).toBe(400)
    // The route checks the loosest cap of any list (Start: 2 extra CRMs on 2026-12); the store checks the exact one.
    const abovePlan = await request('route-start-3-crm', { integrationSlotQuantity: 3 })
    expect(abovePlan.status).toBe(400)
    expect(JSON.stringify(await abovePlan.json())).toContain('ABOVE_PLAN_LIMIT')

    const yearly = await request('route-year', { billingPeriod: 'YEAR' })
    expect(yearly.status).toBe(201)
    expect(billingStore.createOrReuseCheckout).toHaveBeenLastCalledWith(
      expect.objectContaining({ planCode: 'START', billingPeriod: 'YEAR' }),
    )
    expect(vi.mocked(provider.createPayment)).toHaveBeenLastCalledWith(
      expect.objectContaining({ description: 'AERA START · 12 мес.' }),
    )
    const weekly = await request('route-week', { billingPeriod: 'WEEK' })
    expect(weekly.status).toBe(400)
    expect(JSON.stringify(await weekly.json())).toContain('billingPeriod')
  })

  it('allows owner to schedule and resume cancellation without provider calls', async () => {
    vi.mocked(lifecycle.scheduleCancellation).mockClear()
    vi.mocked(lifecycle.resumeCancellation).mockClear()
    const providerCreatesBefore = vi.mocked(provider.createPayment).mock.calls.length
    const providerGetsBefore = getPayment.mock.calls.length

    const cancel = await lifecycleRequest(ownerAuthorization, 'cancel')
    expect(cancel.status).toBe(200)
    expect(await cancel.json()).toMatchObject({
      status: 'ACTIVE',
      cancelAtPeriodEnd: true,
      canceledAt: null,
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    })
    expect(lifecycle.scheduleCancellation).toHaveBeenCalledWith(DEMO_WORKSPACE_ID, NOW)

    const resume = await lifecycleRequest(ownerAuthorization, 'resume')
    expect(resume.status).toBe(200)
    expect(await resume.json()).toMatchObject({
      status: 'ACTIVE',
      cancelAtPeriodEnd: false,
      canceledAt: null,
    })
    expect(lifecycle.resumeCancellation).toHaveBeenCalledWith(DEMO_WORKSPACE_ID, NOW)
    expect(vi.mocked(provider.createPayment).mock.calls.length).toBe(providerCreatesBefore)
    expect(getPayment.mock.calls.length).toBe(providerGetsBefore)
  })

  it('denies cancel and resume to admin/member roles', async () => {
    for (const role of ['admin', 'member'] as const) {
      const userId = `user_lifecycle_${role}`
      const session = await ctx.auth.issueSession(userId, 'test')
      await ctx.runtime.store.addMembership({
        workspaceId: DEMO_WORKSPACE_ID,
        userId,
        role,
      })
      for (const action of ['cancel', 'resume'] as const) {
        const response = await lifecycleRequest(`Bearer ${session.accessToken}`, action)
        expect(response.status).toBe(403)
      }
    }
  })

  it('maps missing subscription and lifecycle conflicts without leaking provider authority', async () => {
    vi.mocked(lifecycle.scheduleCancellation)
      .mockRejectedValueOnce(new BillingLifecycleStoreError('SUBSCRIPTION_NOT_FOUND'))
      .mockRejectedValueOnce(new BillingLifecycleStoreError('SUBSCRIPTION_LIFECYCLE_CONFLICT'))

    const missing = await lifecycleRequest(ownerAuthorization, 'cancel')
    expect(missing.status).toBe(404)
    expect((await missing.json()).error.code).toBe('SUBSCRIPTION_NOT_FOUND')

    const conflict = await lifecycleRequest(ownerAuthorization, 'cancel')
    expect(conflict.status).toBe(409)
    expect((await conflict.json()).error.code).toBe('SUBSCRIPTION_LIFECYCLE_CONFLICT')
  })

  it('fails lifecycle locally with 503 when that authority is not composed', async () => {
    const withoutLifecycle = await bootstrapDemoApi({ now: () => NOW, billing })
    const response = await withoutLifecycle.app.request('/v1/auth/demo-session', { method: 'POST' })
    const session = (await response.json()) as AuthSessionDto
    const result = await lifecycleRequest(
      `Bearer ${session.accessToken}`,
      'cancel',
      withoutLifecycle.app,
    )
    expect(result.status).toBe(503)
    expect((await result.json()).error.code).toBe('BILLING_LIFECYCLE_UNAVAILABLE')
  })

  it('accepts a payment-bound YooKassa webhook without a user session', async () => {
    const response = await ctx.app.request('/v1/billing/yookassa/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'notification',
        event: 'payment.succeeded',
        object: { id: providerPaymentId, status: 'succeeded' },
      }),
    })
    expect(response.status).toBe(200)
    expect(getPayment).toHaveBeenCalledWith(providerPaymentId)
  })

  it('rejects an unknown provider payment before provider GET even without a user session', async () => {
    const callsBefore = getPayment.mock.calls.length
    const response = await ctx.app.request('/v1/billing/yookassa/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'notification',
        event: 'payment.succeeded',
        object: { id: 'provider_unknown', status: 'succeeded' },
      }),
    })
    expect(response.status).toBe(500)
    expect(getPayment).toHaveBeenCalledTimes(callsBefore)
  })
})
