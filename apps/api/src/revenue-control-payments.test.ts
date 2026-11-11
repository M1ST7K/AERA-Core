import type { AeraDatabase } from '@aera/db'
import { describe, expect, it, vi } from 'vitest'
import { BillingStoreError } from '@aera/db'
import { TBankApiError } from './tbank'
import { prodamusSignature, parsePhpFormBody, ProdamusClient } from './prodamus'
import {
  RevenueControlCheckoutUnavailableError,
  RevenueControlPaymentService,
  RevenueControlWebhookError,
  TrialChargeForbiddenError,
  type RevenueControlPaymentStore,
} from './revenue-control-payments'

const NOW = new Date('2026-10-20T12:00:00.000Z')

function checkoutContext(input: {
  provider: 'TBANK' | 'CLOUDPAYMENTS' | 'PRODAMUS'
  currency: 'RUB' | 'USD'
}) {
  return {
    checkout: {
      id: 'chk_123',
      workspaceId: 'ws_1',
      subscriptionId: 'sub_1',
      provider: input.provider,
      idempotencyKey: 'idem-1',
      requestFingerprint: 'fingerprint',
      status: 'CREATED' as const,
      planPriceId: input.currency === 'RUB' ? 'price_start_rub' : 'price_start_usd',
      integrationSlotPriceId: null,
      integrationSlotQuantity: 0,
      aiRequestPackPriceId: null,
      aiRequestPackQuantity: 0,
      amountMinor: input.currency === 'RUB' ? 299_000 : 4_900,
      currency: input.currency,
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
    billingPeriod: 'MONTH' as const,
    planCode: 'START' as const,
  }
}

function paymentStore(
  context: ReturnType<typeof checkoutContext>,
  overrides: Partial<RevenueControlPaymentStore> = {},
): RevenueControlPaymentStore {
  return {
    createOrReuseCheckout: vi.fn(async () => context),
    createOrReuseAddonCheckout: vi.fn(async () => context),
    failCheckout: vi.fn(async () => undefined),
    findOpenCheckout: vi.fn(async () => undefined),
    releaseAbandonedCheckout: vi.fn(async () => undefined),
    attachProviderPayment: vi.fn(async ({ providerPaymentId }) => ({
      id: 'pay_1',
      workspaceId: context.checkout.workspaceId,
      subscriptionId: 'sub_1',
      checkoutAttemptId: context.checkout.id,
      provider: context.checkout.provider,
      providerPaymentId,
      status: 'PENDING' as const,
      amountMinor: context.checkout.amountMinor,
      currency: context.checkout.currency,
      refundedAmountMinor: 0,
      paidAt: null,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    })),
    findPaymentByProviderId: vi.fn(async () => undefined),
    journalWebhook: vi.fn(async (input) => ({
      created: true,
      event: {
        id: 'wev_1',
        provider: input.provider,
        providerEventId: input.providerEventId,
        payloadHash: input.payloadHash,
        payload: input.payload,
        status: 'RECEIVED' as const,
        eventType: input.eventType,
        occurredAt: input.occurredAt.toISOString(),
        processedAt: null,
        failureCode: null,
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
      },
    })),
    markWebhookProcessed: vi.fn(async () => undefined),
    markWebhookFailed: vi.fn(async () => undefined),
    applyVerifiedProviderPayment: vi.fn(async () => ({
      id: 'pay_1',
      workspaceId: context.checkout.workspaceId,
      subscriptionId: 'sub_1',
      checkoutAttemptId: context.checkout.id,
      provider: context.checkout.provider,
      providerPaymentId: 'provider_1',
      status: 'SUCCEEDED' as const,
      amountMinor: context.checkout.amountMinor,
      currency: context.checkout.currency,
      refundedAmountMinor: 0,
      paidAt: NOW.toISOString(),
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    })),
    ...overrides,
  }
}

const noDb = {} as AeraDatabase

describe('RevenueControlPaymentService', () => {
  it('does not list Stripe as a Revenue Control acquirer', () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    const service = new RevenueControlPaymentService({
      store: paymentStore(context),
      db: noDb,
      tbank: { initPayment: vi.fn() } as never,
      cloudPayments: { createOrder: vi.fn() } as never,
      now: () => NOW,
    })
    expect(JSON.stringify(service.checkoutAuthority('RUB'))).not.toMatch(/STRIPE/i)
    expect(JSON.stringify(service.checkoutAuthority('USD'))).not.toMatch(/STRIPE/i)
  })

  it.each([
    { provider: 'TBANK' as const, currency: 'RUB' as const },
    { provider: 'CLOUDPAYMENTS' as const, currency: 'USD' as const },
  ])(
    'forbids a premature $provider capture without initiating either gateway or a checkout record',
    async ({ provider, currency }) => {
      const context = checkoutContext({ provider, currency })
      const initPayment = vi.fn()
      const createOrder = vi.fn()
      const store = paymentStore(context)
      const service = new RevenueControlPaymentService({
        store,
        db: {
          select: () => ({
            from: () => ({
              innerJoin: () => ({
                where: () => ({
                  limit: async () => [{ trialEndsAt: '2026-11-10T12:00:00.000Z' }],
                }),
              }),
            }),
          }),
        } as never,
        tbank: { initPayment, getPayment: vi.fn(), verifyNotification: vi.fn() } as never,
        cloudPayments: { createOrder, findPayment: vi.fn(), verifyNotification: vi.fn() } as never,
        now: () => new Date('2026-11-03T12:00:00.000Z'),
      })
      await expect(
        service.createCheckout({
          workspaceId: 'ws_1',
          baseCurrency: currency,
          planCode: 'START',
          integrationSlotQuantity: 0,
          billingPeriod: 'MONTH',
          idempotencyKey: `idem-trial-${provider}`,
        }),
      ).rejects.toBeInstanceOf(TrialChargeForbiddenError)
      expect(initPayment).not.toHaveBeenCalled()
      expect(createOrder).not.toHaveBeenCalled()
      expect(store.createOrReuseCheckout).not.toHaveBeenCalled()
    },
  )

  it('projects provider readiness from workspace market and configured providers only', () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    const service = new RevenueControlPaymentService({
      store: paymentStore(context),
      db: noDb,
      tbank: {
        initPayment: vi.fn(),
        getPayment: vi.fn(),
        verifyNotification: vi.fn(),
      } as never,
      cloudPayments: {
        createOrder: vi.fn(),
        findPayment: vi.fn(),
        verifyNotification: vi.fn(),
      } as never,
      now: () => NOW,
    })

    expect(service.checkoutAuthority('RUB')).toEqual({
      provider: 'TBANK',
      ready: true,
      currency: 'RUB',
    })
    expect(service.checkoutAuthority('USD')).toEqual({
      provider: 'CLOUDPAYMENTS',
      ready: true,
      currency: 'USD',
    })
    expect(service.checkoutAuthority('EUR')).toEqual({ provider: 'NONE', ready: false })
  })

  it('marks T-Bank checkout as test mode only for a DEMO terminal', () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    const service = new RevenueControlPaymentService({
      store: paymentStore(context),
      db: noDb,
      tbank: { testMode: true, initPayment: vi.fn() } as never,
      now: () => NOW,
    })
    expect(service.checkoutAuthority('RUB')).toEqual({
      provider: 'TBANK',
      ready: true,
      currency: 'RUB',
      testMode: true,
    })
    expect(service.checkoutAuthority('USD')).toEqual({
      provider: 'NONE',
      ready: false,
      currency: 'USD',
    })
  })

  it('adds the monthly AI pack to the plan checkout and names it on the receipt', async () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    context.checkout.aiRequestPackPriceId = 'ai_pack_1000_price_month_2026_10_20' as never
    context.checkout.aiRequestPackQuantity = 1
    context.checkout.amountMinor = 299_000 + 99_000
    const store = paymentStore(context)
    const initPayment = vi.fn(async () => ({
      id: 'tb_2',
      orderId: 'chk_123',
      providerStatus: 'NEW',
      state: 'pending' as const,
      amountMinor: 398_000,
      currency: 'RUB' as const,
      paid: false,
      paidAt: null,
      confirmationUrl: 'https://securepay.tinkoff.ru/pay/2',
    }))
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      tbank: { initPayment, getPayment: vi.fn(), verifyNotification: vi.fn() } as never,
      now: () => NOW,
    })

    await service.createCheckout({
      workspaceId: 'ws_1',
      baseCurrency: 'RUB',
      planCode: 'START',
      integrationSlotQuantity: 0,
      aiRequestPackQuantity: 1,
      billingPeriod: 'MONTH',
      idempotencyKey: 'idem-2',
    })

    expect(store.createOrReuseCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ aiRequestPackQuantity: 1 }),
    )
    expect(initPayment).toHaveBeenCalledWith({
      amountMinor: 398_000,
      orderId: 'chk_123',
      description: 'AERA START +1000 AI',
    })
  })

  it('starts an add-on payment for a paid period and names what it adds and until when', async () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    context.checkout.aiRequestPackPriceId = 'ai_pack_1000_price_month_2026_10_20' as never
    context.checkout.aiRequestPackQuantity = 1
    context.checkout.amountMinor = 49_500
    context.subscription.currentPeriodEnd = '2026-11-20T09:00:00.000Z' as never
    const store = paymentStore(context)
    const initPayment = vi.fn(async () => ({
      id: 'tb_3',
      orderId: 'chk_123',
      providerStatus: 'NEW',
      state: 'pending' as const,
      amountMinor: 49_500,
      currency: 'RUB' as const,
      paid: false,
      paidAt: null,
      confirmationUrl: 'https://securepay.tinkoff.ru/pay/3',
    }))
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      tbank: { initPayment, getPayment: vi.fn(), verifyNotification: vi.fn() } as never,
      now: () => NOW,
    })

    const result = await service.createAddonCheckout({
      workspaceId: 'ws_1',
      baseCurrency: 'RUB',
      integrationSlotQuantity: 0,
      aiRequestPackQuantity: 1,
      idempotencyKey: 'idem-addon',
    })

    expect(store.createOrReuseAddonCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ aiRequestPackQuantity: 1, provider: 'TBANK', currency: 'RUB' }),
    )
    expect(initPayment).toHaveBeenCalledWith({
      amountMinor: 49_500,
      orderId: 'chk_123',
      description: 'AERA START add-on +1000 AI until 2026-11-20',
    })
    expect(result.confirmationUrl).toBe('https://securepay.tinkoff.ru/pay/3')
  })

  it('releases the checkout when T-Bank refuses to start the payment', async () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    const store = paymentStore(context)
    const initPayment = vi.fn(async () => {
      throw new TBankApiError(200, '309', 'Неверные параметры')
    })
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      tbank: { initPayment, getPayment: vi.fn(), verifyNotification: vi.fn() } as never,
      now: () => NOW,
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(
      service.createCheckout({
        workspaceId: 'ws_1',
        baseCurrency: 'RUB',
        planCode: 'START',
        integrationSlotQuantity: 0,
        billingPeriod: 'MONTH',
        idempotencyKey: 'idem-fail',
      }),
    ).rejects.toBeInstanceOf(TBankApiError)
    expect(store.failCheckout).toHaveBeenCalledWith({ checkoutId: 'chk_123', at: NOW })
    expect(store.attachProviderPayment).not.toHaveBeenCalled()
    expect(error.mock.calls[0]?.join(' ')).toContain('309 Неверные параметры')
    error.mockRestore()
  })

  it('cancels an unpaid T-Bank page the customer left and starts the new purchase', async () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    const abandoned = {
      ...context.checkout,
      id: 'chk_old',
      status: 'PROVIDER_PENDING' as const,
      providerCheckoutId: '7001',
      providerConfirmationUrl: 'https://pay.tbank.ru/old',
    }
    const createOrReuseCheckout = vi
      .fn()
      .mockRejectedValueOnce(new BillingStoreError('CHECKOUT_ALREADY_OPEN'))
      .mockResolvedValue(context)
    const store = paymentStore(context, {
      createOrReuseCheckout,
      findOpenCheckout: vi.fn(async () => abandoned),
    })
    const getPayment = vi.fn(async () => ({ providerStatus: 'FORM_SHOWED', state: 'pending' }))
    const cancelUnpaidPayment = vi.fn(async () => ({
      providerStatus: 'CANCELED',
      state: 'canceled',
    }))
    const initPayment = vi.fn(async () => ({
      id: 'tb_new',
      orderId: 'chk_123',
      providerStatus: 'NEW',
      state: 'pending' as const,
      amountMinor: 299_000,
      currency: 'RUB' as const,
      paid: false,
      paidAt: null,
      confirmationUrl: 'https://pay.tbank.ru/new',
    }))
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      tbank: { initPayment, getPayment, cancelUnpaidPayment, verifyNotification: vi.fn() } as never,
      now: () => NOW,
    })

    const result = await service.createCheckout({
      workspaceId: 'ws_1',
      baseCurrency: 'RUB',
      planCode: 'START',
      integrationSlotQuantity: 0,
      billingPeriod: 'MONTH',
      idempotencyKey: 'idem-new',
    })

    expect(cancelUnpaidPayment).toHaveBeenCalledWith('7001')
    expect(store.releaseAbandonedCheckout).toHaveBeenCalledWith({ checkoutId: 'chk_old', at: NOW })
    expect(createOrReuseCheckout).toHaveBeenCalledTimes(2)
    expect(result.confirmationUrl).toBe('https://pay.tbank.ru/new')
  })

  it('never cancels a T-Bank payment the customer has already paid or is paying', async () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    const store = paymentStore(context, {
      createOrReuseCheckout: vi.fn(async () => {
        throw new BillingStoreError('CHECKOUT_ALREADY_OPEN')
      }),
      findOpenCheckout: vi.fn(async () => ({
        ...context.checkout,
        status: 'PROVIDER_PENDING' as const,
        providerCheckoutId: '7002',
        providerConfirmationUrl: 'https://pay.tbank.ru/old',
      })),
    })
    const cancelUnpaidPayment = vi.fn()
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      tbank: {
        initPayment: vi.fn(),
        getPayment: vi.fn(async () => ({
          providerStatus: 'AUTHORIZED',
          state: 'waiting_for_capture',
        })),
        cancelUnpaidPayment,
        verifyNotification: vi.fn(),
      } as never,
      now: () => NOW,
    })

    await expect(
      service.createCheckout({
        workspaceId: 'ws_1',
        baseCurrency: 'RUB',
        planCode: 'START',
        integrationSlotQuantity: 0,
        billingPeriod: 'MONTH',
        idempotencyKey: 'idem-new',
      }),
    ).rejects.toMatchObject({ code: 'CHECKOUT_ALREADY_OPEN' })
    expect(cancelUnpaidPayment).not.toHaveBeenCalled()
    expect(store.releaseAbandonedCheckout).not.toHaveBeenCalled()
  })

  it('asks for a fresh attempt instead of reusing a failed checkout', async () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    context.checkout.status = 'FAILED' as never
    const initPayment = vi.fn()
    const service = new RevenueControlPaymentService({
      store: paymentStore(context),
      db: noDb,
      tbank: { initPayment, getPayment: vi.fn(), verifyNotification: vi.fn() } as never,
      now: () => NOW,
    })

    await expect(
      service.createCheckout({
        workspaceId: 'ws_1',
        baseCurrency: 'RUB',
        planCode: 'START',
        integrationSlotQuantity: 0,
        billingPeriod: 'MONTH',
        idempotencyKey: 'idem-fail',
      }),
    ).rejects.toMatchObject({ code: 'CHECKOUT_FAILED' })
    expect(initPayment).not.toHaveBeenCalled()
  })

  it('creates a T-Bank RUB checkout from server-owned amount', async () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    const store = paymentStore(context)
    const initPayment = vi.fn(async () => ({
      id: 'tb_1',
      orderId: 'chk_123',
      providerStatus: 'NEW',
      state: 'pending' as const,
      amountMinor: 299_000,
      currency: 'RUB' as const,
      paid: false,
      paidAt: null,
      confirmationUrl: 'https://securepay.tinkoff.ru/pay/1',
    }))
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      tbank: { initPayment, getPayment: vi.fn(), verifyNotification: vi.fn() } as never,
      now: () => NOW,
    })

    const result = await service.createCheckout({
      workspaceId: 'ws_1',
      baseCurrency: 'RUB',
      planCode: 'START',
      integrationSlotQuantity: 0,
      billingPeriod: 'MONTH',
      idempotencyKey: 'idem-1',
    })

    expect(store.createOrReuseCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws_1',
        provider: 'TBANK',
        currency: 'RUB',
        aiRequestPackQuantity: 0,
        at: NOW,
      }),
    )
    expect(initPayment).toHaveBeenCalledWith({
      amountMinor: 299_000,
      orderId: 'chk_123',
      description: 'AERA START',
    })
    expect(store.attachProviderPayment).toHaveBeenCalledWith(
      expect.objectContaining({ checkoutId: 'chk_123', providerPaymentId: 'tb_1' }),
    )
    expect(result).toEqual({
      checkoutId: 'chk_123',
      provider: 'TBANK',
      amountMinor: 299_000,
      currency: 'RUB',
      confirmationUrl: 'https://securepay.tinkoff.ru/pay/1',
    })
  })

  it('records CHECKOUT_STARTED and PAYMENT_SUCCEEDED without IP', async () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    const store = paymentStore(context, {
      findPaymentByProviderId: vi.fn(async () => ({
        id: 'pay_1',
        workspaceId: 'ws_1',
        subscriptionId: 'sub_1',
        checkoutAttemptId: 'chk_123',
        provider: 'TBANK' as const,
        providerPaymentId: 'tb_1',
        status: 'PENDING' as const,
        amountMinor: 299_000,
        currency: 'RUB' as const,
        refundedAmountMinor: 0,
        paidAt: null,
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
      })),
    })
    const events: Array<{ kind: string; details?: Record<string, unknown> }> = []
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      onValueEvent: async (event) => {
        events.push(event)
      },
      tbank: {
        initPayment: vi.fn(async () => ({
          id: 'tb_1',
          orderId: 'chk_123',
          providerStatus: 'NEW',
          state: 'pending' as const,
          amountMinor: 299_000,
          currency: 'RUB' as const,
          paid: false,
          paidAt: null,
          confirmationUrl: 'https://securepay.tinkoff.ru/pay/1',
        })),
        verifyNotification: vi.fn(() => ({
          paymentId: 'tb_1',
          orderId: 'chk_123',
          amountMinor: 299_000,
          providerStatus: 'CONFIRMED',
          state: 'succeeded' as const,
          providerEventId: 'evt_1',
        })),
        getPayment: vi.fn(async () => ({
          id: 'tb_1',
          orderId: 'chk_123',
          providerStatus: 'CONFIRMED',
          state: 'succeeded' as const,
          amountMinor: 299_000,
          currency: 'RUB' as const,
          paid: true,
          paidAt: NOW.toISOString(),
          confirmationUrl: null,
        })),
      } as never,
      now: () => NOW,
    })

    await service.createCheckout({
      workspaceId: 'ws_1',
      baseCurrency: 'RUB',
      planCode: 'START',
      integrationSlotQuantity: 0,
      billingPeriod: 'MONTH',
      idempotencyKey: 'idem-1',
    })
    await service.handleTBankWebhook('{"ok":true}')

    expect(events.map((event) => event.kind)).toEqual(['CHECKOUT_STARTED', 'PAYMENT_SUCCEEDED'])
    expect(JSON.stringify(events)).not.toMatch(/ip|userAgent|prompt/i)
  })

  it('creates a CloudPayments USD hosted order with server-owned InvoiceId and AccountId', async () => {
    const context = checkoutContext({ provider: 'CLOUDPAYMENTS', currency: 'USD' })
    const store = paymentStore(context)
    const createOrder = vi.fn(async () => ({
      orderId: 'cp_order_1',
      invoiceId: 'chk_123',
      accountId: 'ws_1',
      amountMinor: 4_900,
      currency: 'USD' as const,
      confirmationUrl: 'https://orders.cloudpayments.ru/d/cp_order_1',
    }))
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      cloudPayments: { createOrder, findPayment: vi.fn(), verifyNotification: vi.fn() } as never,
      now: () => NOW,
    })

    const result = await service.createCheckout({
      workspaceId: 'ws_1',
      baseCurrency: 'USD',
      planCode: 'START',
      integrationSlotQuantity: 0,
      billingPeriod: 'MONTH',
      idempotencyKey: 'idem-1',
    })

    expect(store.createOrReuseCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'CLOUDPAYMENTS',
        currency: 'USD',
        aiRequestPackQuantity: 0,
      }),
    )
    expect(createOrder).toHaveBeenCalledWith({
      amountMinor: 4_900,
      invoiceId: 'chk_123',
      accountId: 'ws_1',
      description: 'AERA START',
      idempotencyKey: 'chk_123',
    })
    expect(store.attachProviderPayment).toHaveBeenCalledWith(
      expect.objectContaining({ checkoutId: 'chk_123', providerPaymentId: 'cp_order_1' }),
    )
    expect(result.provider).toBe('CLOUDPAYMENTS')
    expect(result.currency).toBe('USD')
  })

  it('fails closed for unsupported or unconfigured workspace markets', async () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    const service = new RevenueControlPaymentService({
      store: paymentStore(context),
      db: noDb,
      now: () => NOW,
    })

    expect(service.checkoutAuthority('RUB')).toEqual({
      provider: 'NONE',
      ready: false,
      currency: 'RUB',
    })
    expect(service.checkoutAuthority('USD')).toEqual({
      provider: 'NONE',
      ready: false,
      currency: 'USD',
    })
    expect(service.checkoutAuthority('AED')).toEqual({ provider: 'NONE', ready: false })
    await expect(
      service.createCheckout({
        workspaceId: 'ws_1',
        baseCurrency: 'AED',
        planCode: 'START',
        integrationSlotQuantity: 0,
        billingPeriod: 'MONTH',
        idempotencyKey: 'idem-1',
      }),
    ).rejects.toBeInstanceOf(RevenueControlCheckoutUnavailableError)
  })

  it('rejects invalid T-Bank notification before journaling', async () => {
    const context = checkoutContext({ provider: 'TBANK', currency: 'RUB' })
    const store = paymentStore(context)
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      tbank: {
        initPayment: vi.fn(),
        getPayment: vi.fn(),
        verifyNotification: vi.fn(() => {
          throw new Error('Invalid T-Bank notification token')
        }),
      } as never,
      now: () => NOW,
    })

    await expect(service.handleTBankWebhook('{"Token":"bad"}')).rejects.toBeInstanceOf(
      RevenueControlWebhookError,
    )
    expect(store.journalWebhook).not.toHaveBeenCalled()
    expect(store.applyVerifiedProviderPayment).not.toHaveBeenCalled()
  })

  it('rejects invalid CloudPayments HMAC before journaling or DB lookup', async () => {
    const context = checkoutContext({ provider: 'CLOUDPAYMENTS', currency: 'USD' })
    const store = paymentStore(context)
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      cloudPayments: {
        createOrder: vi.fn(),
        findPayment: vi.fn(),
        verifyNotification: vi.fn(() => {
          throw new Error('Invalid CloudPayments notification signature')
        }),
      } as never,
      now: () => NOW,
    })

    await expect(service.handleCloudPaymentsWebhook('x=1', 'bad')).rejects.toThrow(/signature/)
    expect(store.journalWebhook).not.toHaveBeenCalled()
    expect(store.applyVerifiedProviderPayment).not.toHaveBeenCalled()
  })
})

describe('RevenueControlPaymentService with Prodamus', () => {
  const SECRET = 'prodamus-secret'
  const prodamusConfig = {
    formUrl: 'https://aera.payform.ru/',
    secretKey: SECRET,
    notificationUrl: 'https://api.aera.test/v1/billing/prodamus/webhook',
  }
  const localPaymentRow = {
    id: 'pay_1',
    workspaceId: 'ws_1',
    subscriptionId: 'sub_1',
    checkoutAttemptId: 'chk_123',
    provider: 'PRODAMUS' as const,
    providerPaymentId: 'chk_123',
    status: 'PENDING' as const,
    amountMinor: 4_900,
    currency: 'USD',
    refundedAmountMinor: 0,
    paidAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  }
  const dbWith = (rows: unknown[]) =>
    ({
      select: () => ({ from: () => ({ where: () => ({ limit: async () => rows }) }) }),
    }) as unknown as AeraDatabase
  const signed = (overrides: Record<string, string> = {}) => {
    const rawBody = new URLSearchParams({
      date: '2026-11-11 15:04:05+03:00',
      order_id: '7654321',
      order_num: 'chk_123',
      sum: '49.00',
      currency: 'usd',
      payment_status: 'success',
      ...overrides,
    }).toString()
    return { rawBody, sign: prodamusSignature(parsePhpFormBody(rawBody), SECRET) }
  }

  it('routes USD checkout to Prodamus ahead of CloudPayments', () => {
    const service = new RevenueControlPaymentService({
      store: paymentStore(checkoutContext({ provider: 'PRODAMUS', currency: 'USD' })),
      db: noDb,
      cloudPayments: { createOrder: vi.fn() } as never,
      prodamus: new ProdamusClient(prodamusConfig, vi.fn()),
      now: () => NOW,
    })
    expect(service.checkoutAuthority('USD')).toEqual({
      provider: 'PRODAMUS',
      ready: true,
      currency: 'USD',
    })
    expect(service.checkoutAuthority('RUB').provider).toBe('NONE')
  })

  it('creates a Prodamus link keyed by our checkout id', async () => {
    const context = checkoutContext({ provider: 'PRODAMUS', currency: 'USD' })
    const store = paymentStore(context)
    const createPaymentLink = vi.fn(async () => ({
      checkoutId: 'chk_123',
      amountMinor: 4_900,
      currency: 'USD' as const,
      confirmationUrl: 'https://aera.payform.ru/p/abc/',
    }))
    const service = new RevenueControlPaymentService({
      store,
      db: noDb,
      prodamus: { createPaymentLink, verifyNotification: vi.fn() } as never,
      now: () => NOW,
    })
    const result = await service.createCheckout({
      workspaceId: 'ws_1',
      baseCurrency: 'USD',
      planCode: 'START',
      integrationSlotQuantity: 0,
      billingPeriod: 'MONTH',
      idempotencyKey: 'idem-1',
      customerEmail: 'owner@aera.test',
    })
    expect(store.createOrReuseCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'PRODAMUS', currency: 'USD' }),
    )
    expect(createPaymentLink).toHaveBeenCalledWith({
      checkoutId: 'chk_123',
      amountMinor: 4_900,
      currency: 'USD',
      description: 'AERA START',
      customerEmail: 'owner@aera.test',
    })
    expect(store.attachProviderPayment).toHaveBeenCalledWith(
      expect.objectContaining({ checkoutId: 'chk_123', providerPaymentId: 'chk_123' }),
    )
    expect(result).toEqual({
      checkoutId: 'chk_123',
      provider: 'PRODAMUS',
      amountMinor: 4_900,
      currency: 'USD',
      confirmationUrl: 'https://aera.payform.ru/p/abc/',
    })
  })

  it('applies a signed successful notification once', async () => {
    const store = paymentStore(checkoutContext({ provider: 'PRODAMUS', currency: 'USD' }))
    const service = new RevenueControlPaymentService({
      store,
      db: dbWith([localPaymentRow]),
      prodamus: new ProdamusClient(prodamusConfig, vi.fn()),
      now: () => NOW,
    })
    const { rawBody, sign } = signed()
    await expect(service.handleProdamusWebhook(rawBody, sign)).resolves.toEqual({
      duplicate: false,
    })
    expect(store.journalWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'PRODAMUS', providerEventId: '7654321:success' }),
    )
    expect(store.applyVerifiedProviderPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'PRODAMUS',
        providerPaymentId: 'chk_123',
        providerState: 'succeeded',
        amountMinor: 4_900,
        currency: 'USD',
        paid: true,
        paidAt: '2026-11-11T12:04:05.000Z',
      }),
      NOW,
    )
    expect(store.markWebhookProcessed).toHaveBeenCalled()
  })

  it('rejects a bad signature before journaling and a wrong amount before applying', async () => {
    const store = paymentStore(checkoutContext({ provider: 'PRODAMUS', currency: 'USD' }))
    const service = new RevenueControlPaymentService({
      store,
      db: dbWith([localPaymentRow]),
      prodamus: new ProdamusClient(prodamusConfig, vi.fn()),
      now: () => NOW,
    })
    const { rawBody } = signed()
    await expect(service.handleProdamusWebhook(rawBody, 'f'.repeat(64))).rejects.toBeInstanceOf(
      RevenueControlWebhookError,
    )
    const cheaper = signed({ sum: '1.00' })
    await expect(
      service.handleProdamusWebhook(cheaper.rawBody, cheaper.sign),
    ).rejects.toBeInstanceOf(RevenueControlWebhookError)
    const rubles = signed({ currency: 'rub' })
    await expect(service.handleProdamusWebhook(rubles.rawBody, rubles.sign)).rejects.toBeInstanceOf(
      RevenueControlWebhookError,
    )
    expect(store.journalWebhook).not.toHaveBeenCalled()
    expect(store.applyVerifiedProviderPayment).not.toHaveBeenCalled()
  })
})
