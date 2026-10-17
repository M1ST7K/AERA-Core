import { BillingStoreError } from '@aera/db'
import { describe, expect, it, vi } from 'vitest'
import {
  BillingPaymentService,
  type BillingCheckoutLifecycle,
  type BillingPaymentProvider,
  type BillingPaymentStore,
} from './billing-payments'
import type { YooKassaPayment } from './yookassa'

const NOW = new Date('2026-10-11T21:00:00.000Z')

const checkoutContext = {
  checkout: {
    id: 'chk_123',
    workspaceId: 'ws_1',
    subscriptionId: 'sub_1',
    provider: 'YOOKASSA' as const,
    idempotencyKey: 'client-key',
    requestFingerprint: 'fingerprint',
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
    id: 'sub_1',
    workspaceId: 'ws_1',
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
  planCode: 'START' as const,
  billingPeriod: 'MONTH' as const,
}

const providerPayment = (overrides: Partial<YooKassaPayment> = {}): YooKassaPayment => ({
  id: 'provider_pay_1',
  status: 'pending',
  paid: false,
  amountMinor: 299_000,
  currency: 'RUB',
  createdAt: NOW.toISOString(),
  capturedAt: null,
  confirmationUrl: 'https://yookassa.test/confirm',
  metadata: {
    checkout_attempt_id: 'chk_123',
    workspace_id: 'ws_1',
    plan_code: 'START',
  },
  cancellationReason: null,
  ...overrides,
})

const localPayment = () => ({
  id: 'pay_1',
  workspaceId: 'ws_1',
  subscriptionId: 'sub_1',
  checkoutAttemptId: 'chk_123',
  provider: 'YOOKASSA' as const,
  providerPaymentId: 'provider_pay_1',
  status: 'PENDING' as const,
  amountMinor: 299_000,
  currency: 'RUB' as const,
  refundedAmountMinor: 0,
  paidAt: null,
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
})

function store(overrides: Partial<BillingPaymentStore> = {}): BillingPaymentStore {
  return {
    createOrReuseCheckout: vi.fn(async () => checkoutContext),
    attachProviderPayment: vi.fn(async () => localPayment()),
    findPaymentByProviderId: vi.fn(async (providerPaymentId) =>
      providerPaymentId === 'provider_pay_1' ? localPayment() : undefined,
    ),
    journalWebhook: vi.fn(async () => ({
      created: true,
      event: {
        id: 'wev_1',
        provider: 'YOOKASSA' as const,
        providerEventId: 'payment.succeeded:provider_pay_1',
        payloadHash: 'sha256:test',
        payload: {},
        status: 'RECEIVED' as const,
        eventType: 'payment.succeeded',
        occurredAt: NOW.toISOString(),
        processedAt: null,
        failureCode: null,
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
      },
    })),
    markWebhookProcessed: vi.fn(async () => undefined),
    markWebhookFailed: vi.fn(async () => undefined),
    applyVerifiedProviderPayment: vi.fn(async () => ({
      ...localPayment(),
      status: 'SUCCEEDED' as const,
      paidAt: NOW.toISOString(),
    })),
    ...overrides,
  }
}

const webhook = JSON.stringify({
  type: 'notification',
  event: 'payment.succeeded',
  object: { id: 'provider_pay_1', status: 'succeeded' },
})

describe('BillingPaymentService', () => {
  it('creates provider payment from canonical checkout amount and server-owned provider key', async () => {
    const db = store()
    const createPayment = vi.fn(async () =>
      providerPayment({ status: 'succeeded', paid: true, capturedAt: NOW.toISOString() }),
    )
    const provider: BillingPaymentProvider = {
      createPayment,
      getPayment: vi.fn(async () => providerPayment()),
    }
    const service = new BillingPaymentService(db, provider, () => NOW)

    const result = await service.createCheckout({
      workspaceId: 'ws_1',
      planCode: 'START',
      integrationSlotQuantity: 0,
      idempotencyKey: 'client-key',
    })

    expect(createPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountMinor: 299_000,
        idempotencyKey: 'chk_123',
        metadata: {
          checkout_attempt_id: 'chk_123',
          workspace_id: 'ws_1',
          plan_code: 'START',
        },
      }),
    )
    expect(db.attachProviderPayment).toHaveBeenCalled()
    expect(db.applyVerifiedProviderPayment).not.toHaveBeenCalled()
    expect(result.confirmationUrl).toBe('https://yookassa.test/confirm')
  })

  it('reconciles one ended paid period and retries the same canonical checkout once', async () => {
    const createOrReuseCheckout = vi
      .fn()
      .mockRejectedValueOnce(new BillingStoreError('SUBSCRIPTION_ALREADY_PAID'))
      .mockResolvedValueOnce(checkoutContext)
    const db = store({ createOrReuseCheckout })
    const reconcilePeriodEnd = vi.fn(async () => ({
      ...checkoutContext.subscription,
      status: 'EXPIRED' as const,
      planId: 'plan_start',
      currentPeriodStart: '2026-09-11T21:00:00.000Z',
      currentPeriodEnd: '2026-10-11T21:00:00.000Z',
    }))
    const lifecycle: BillingCheckoutLifecycle = { reconcilePeriodEnd }
    const createPayment = vi.fn(async () => providerPayment())
    const service = new BillingPaymentService(
      db,
      { createPayment, getPayment: vi.fn(async () => providerPayment()) },
      () => NOW,
      lifecycle,
    )

    await expect(
      service.createCheckout({
        workspaceId: 'ws_1',
        planCode: 'START',
        integrationSlotQuantity: 0,
        idempotencyKey: 'client-key',
      }),
    ).resolves.toMatchObject({ checkoutId: 'chk_123', providerPaymentId: 'provider_pay_1' })

    expect(createOrReuseCheckout).toHaveBeenCalledTimes(2)
    expect(createOrReuseCheckout).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ workspaceId: 'ws_1', idempotencyKey: 'client-key', at: NOW }),
    )
    expect(createOrReuseCheckout).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ workspaceId: 'ws_1', idempotencyKey: 'client-key', at: NOW }),
    )
    expect(reconcilePeriodEnd).toHaveBeenCalledOnce()
    expect(reconcilePeriodEnd).toHaveBeenCalledWith('ws_1', NOW)
    expect(createPayment).toHaveBeenCalledOnce()
  })

  it('keeps a live paid period blocked after the single reconciliation retry', async () => {
    const createOrReuseCheckout = vi.fn(async () => {
      throw new BillingStoreError('SUBSCRIPTION_ALREADY_PAID')
    })
    const db = store({ createOrReuseCheckout })
    const reconcilePeriodEnd = vi.fn(async () => ({
      ...checkoutContext.subscription,
      status: 'ACTIVE' as const,
      planId: 'plan_start',
      currentPeriodStart: '2026-10-01T00:00:00.000Z',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    }))
    const lifecycle: BillingCheckoutLifecycle = { reconcilePeriodEnd }
    const createPayment = vi.fn(async () => providerPayment())
    const service = new BillingPaymentService(
      db,
      { createPayment, getPayment: vi.fn(async () => providerPayment()) },
      () => NOW,
      lifecycle,
    )

    await expect(
      service.createCheckout({
        workspaceId: 'ws_1',
        planCode: 'START',
        integrationSlotQuantity: 0,
        idempotencyKey: 'client-key',
      }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_ALREADY_PAID' })

    expect(createOrReuseCheckout).toHaveBeenCalledTimes(2)
    expect(reconcilePeriodEnd).toHaveBeenCalledOnce()
    expect(createPayment).not.toHaveBeenCalled()
  })

  it('rejects a create response that is not bound to the server checkout', async () => {
    const db = store()
    const service = new BillingPaymentService(
      db,
      {
        createPayment: vi.fn(async () =>
          providerPayment({ metadata: { checkout_attempt_id: 'chk_other', workspace_id: 'ws_1' } }),
        ),
        getPayment: vi.fn(async () => providerPayment()),
      },
      () => NOW,
    )

    await expect(
      service.createCheckout({
        workspaceId: 'ws_1',
        planCode: 'START',
        integrationSlotQuantity: 0,
        idempotencyKey: 'client-key',
      }),
    ).rejects.toThrow(/metadata/)
    expect(db.attachProviderPayment).not.toHaveBeenCalled()
  })

  it('rejects a non-HTTPS provider confirmation URL before attaching payment', async () => {
    const db = store()
    const service = new BillingPaymentService(
      db,
      {
        createPayment: vi.fn(async () =>
          providerPayment({ confirmationUrl: 'http://attacker.example/confirm' }),
        ),
        getPayment: vi.fn(async () => providerPayment()),
      },
      () => NOW,
    )

    await expect(
      service.createCheckout({
        workspaceId: 'ws_1',
        planCode: 'START',
        integrationSlotQuantity: 0,
        idempotencyKey: 'client-key',
      }),
    ).rejects.toThrow(/confirmation URL/)
    expect(db.attachProviderPayment).not.toHaveBeenCalled()
  })

  it('rejects unknown provider payment ids before durable journal or provider GET', async () => {
    const db = store({ findPaymentByProviderId: vi.fn(async () => undefined) })
    const getPayment = vi.fn(async () => providerPayment())
    const service = new BillingPaymentService(
      db,
      { createPayment: vi.fn(async () => providerPayment()), getPayment },
      () => NOW,
    )

    await expect(service.handleWebhook(webhook)).rejects.toThrow(/unknown provider payment/)
    expect(db.journalWebhook).not.toHaveBeenCalled()
    expect(getPayment).not.toHaveBeenCalled()
    expect(db.applyVerifiedProviderPayment).not.toHaveBeenCalled()
    expect(db.markWebhookFailed).not.toHaveBeenCalled()
  })

  it('journals before provider GET and applies only the re-fetched provider state', async () => {
    const sequence: string[] = []
    const base = store()
    const db = store({
      journalWebhook: vi.fn(async (input) => {
        sequence.push('journal')
        return base.journalWebhook(input)
      }),
      applyVerifiedProviderPayment: vi.fn(async (snapshot, at) => {
        sequence.push('apply')
        return base.applyVerifiedProviderPayment(snapshot, at)
      }),
      markWebhookProcessed: vi.fn(async () => {
        sequence.push('processed')
      }),
    })
    const provider: BillingPaymentProvider = {
      createPayment: vi.fn(async () => providerPayment()),
      getPayment: vi.fn(async () => {
        sequence.push('get')
        return providerPayment({ status: 'succeeded', paid: true, capturedAt: NOW.toISOString() })
      }),
    }
    const service = new BillingPaymentService(db, provider, () => NOW)

    const result = await service.handleWebhook(webhook)
    expect(sequence).toEqual(['journal', 'get', 'apply', 'processed'])
    expect(result).toEqual({
      duplicate: false,
      providerPaymentId: 'provider_pay_1',
      providerState: 'succeeded',
    })
    expect(db.applyVerifiedProviderPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        providerState: 'succeeded',
        amountMinor: 299_000,
        metadata: expect.objectContaining({ checkout_attempt_id: 'chk_123', workspace_id: 'ws_1' }),
      }),
      NOW,
    )
  })

  it('does not let an early forged succeeded notification consume the durable replay key', async () => {
    const db = store()
    const service = new BillingPaymentService(
      db,
      {
        createPayment: vi.fn(async () => providerPayment()),
        getPayment: vi.fn(async () => providerPayment({ status: 'pending', paid: false })),
      },
      () => NOW,
    )

    await expect(service.handleWebhook(webhook)).rejects.toThrow(/terminal notification/)
    expect(db.applyVerifiedProviderPayment).not.toHaveBeenCalled()
    expect(db.markWebhookProcessed).not.toHaveBeenCalled()
    expect(db.markWebhookFailed).toHaveBeenCalledWith(
      'wev_1',
      'BillingWebhookVerificationError',
      NOW,
    )
  })

  it('rejects a provider GET that returns a different payment id', async () => {
    const db = store()
    const service = new BillingPaymentService(
      db,
      {
        createPayment: vi.fn(async () => providerPayment()),
        getPayment: vi.fn(async () => providerPayment({ id: 'provider_pay_other' })),
      },
      () => NOW,
    )

    await expect(service.handleWebhook(webhook)).rejects.toThrow(/different payment id/)
    expect(db.applyVerifiedProviderPayment).not.toHaveBeenCalled()
    expect(db.markWebhookFailed).toHaveBeenCalledWith(
      'wev_1',
      'BillingWebhookVerificationError',
      NOW,
    )
  })

  it('acknowledges an already processed replay without another provider call or mutation', async () => {
    const base = store()
    const db = store({
      journalWebhook: vi.fn(async () => ({
        ...(await base.journalWebhook({
          providerEventId: 'payment.succeeded:provider_pay_1',
          payloadHash: 'x',
          payload: {},
          eventType: 'payment.succeeded',
          occurredAt: NOW,
        })),
        created: false,
        event: {
          ...(
            await base.journalWebhook({
              providerEventId: 'payment.succeeded:provider_pay_1',
              payloadHash: 'x',
              payload: {},
              eventType: 'payment.succeeded',
              occurredAt: NOW,
            })
          ).event,
          status: 'PROCESSED' as const,
        },
      })),
    })
    const getPayment = vi.fn(async () => providerPayment())
    const service = new BillingPaymentService(
      db,
      { createPayment: vi.fn(async () => providerPayment()), getPayment },
      () => NOW,
    )

    const result = await service.handleWebhook(webhook)
    expect(result.duplicate).toBe(true)
    expect(getPayment).not.toHaveBeenCalled()
    expect(db.applyVerifiedProviderPayment).not.toHaveBeenCalled()
  })

  it('marks the journal failed and returns non-success when provider revalidation fails', async () => {
    const db = store()
    const service = new BillingPaymentService(
      db,
      {
        createPayment: vi.fn(async () => providerPayment()),
        getPayment: vi.fn(async () => {
          throw new Error('provider unavailable')
        }),
      },
      () => NOW,
    )

    await expect(service.handleWebhook(webhook)).rejects.toThrow('provider unavailable')
    expect(db.markWebhookFailed).toHaveBeenCalledWith('wev_1', 'Error', NOW)
    expect(db.markWebhookProcessed).not.toHaveBeenCalled()
  })
})
