import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  BillingPaymentService,
  type BillingPaymentProvider,
  type BillingPaymentStore,
} from './billing-payments'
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
  })),
  attachProviderPayment: vi.fn(async () => localPayment()),
  findPaymentByProviderId: vi.fn(async (id) =>
    id === providerPaymentId ? localPayment() : undefined,
  ),
  journalWebhook: vi.fn(async (input) => ({
    created: true,
    event: {
      id: 'wev_route',
      provider: 'YOOKASSA' as const,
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

beforeAll(async () => {
  ctx = await bootstrapDemoApi({ now: () => NOW, billing })
  const response = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  const session = (await response.json()) as AuthSessionDto
  ownerAuthorization = `Bearer ${session.accessToken}`
})

describe('billing HTTP authority boundary', () => {
  it('allows only the owner billing.manage permission to create checkout', async () => {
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
