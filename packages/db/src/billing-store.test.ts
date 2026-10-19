import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BillingStoreError,
  createPgliteDb,
  DrizzleBillingStore,
  paymentAttempts,
  paymentWebhookEvents,
  payments,
  planPrices,
  subscriptionItems,
  subscriptions,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let store: DrizzleBillingStore
const now = new Date('2026-10-11T20:30:00.000Z')
const legacyAuthority = { providerCode: 'YOOKASSA' as const, currency: 'RUB' as const }

async function createWorkspace(id: string, currency: 'RUB' | 'USD' = 'RUB') {
  await db.insert(workspaces).values({
    id,
    name: id,
    baseCurrency: currency,
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
}

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  store = new DrizzleBillingStore(db as unknown as AeraDatabase)
  await createWorkspace('ws_billing_store')
})

afterEach(async () => close())

async function checkout() {
  return store.createOrReuseCheckout({
    workspaceId: 'ws_billing_store',
    planCode: 'START',
    ...legacyAuthority,
    integrationSlotQuantity: 0,
    idempotencyKey: 'checkout-key-1',
    at: now,
  })
}

const metadataFor = (workspaceId: string, checkoutId: string) => ({
  checkout_attempt_id: checkoutId,
  workspace_id: workspaceId,
})

describe('DrizzleBillingStore', () => {
  it('creates one canonical RUB checkout and reuses only the same authority', async () => {
    const first = await checkout()
    const second = await checkout()
    const concurrent = await Promise.all([checkout(), checkout(), checkout()])

    expect(first.checkout.id).toBe(second.checkout.id)
    expect(new Set(concurrent.map((item) => item.checkout.id))).toEqual(new Set([first.checkout.id]))
    expect(first.checkout).toMatchObject({
      provider: 'YOOKASSA',
      currency: 'RUB',
      amountMinor: 299_000,
      integrationSlotQuantity: 0,
    })

    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'START',
        providerCode: 'TBANK',
        currency: 'RUB',
        integrationSlotQuantity: 0,
        idempotencyKey: 'checkout-key-1',
        at: now,
      }),
    ).rejects.toMatchObject({ code: 'CHECKOUT_IDEMPOTENCY_CONFLICT' })
  })

  it('selects prices by currency and fails closed when the selected currency has no add-on price', async () => {
    const at = new Date('2026-10-20T09:00:00.000Z')
    const usd = await store.createOrReuseCheckout({
      workspaceId: 'ws_billing_store',
      planCode: 'START',
      providerCode: 'CLOUDPAYMENTS',
      currency: 'USD',
      integrationSlotQuantity: 0,
      idempotencyKey: 'checkout-usd',
      at,
    })
    expect(usd.checkout).toMatchObject({
      provider: 'CLOUDPAYMENTS',
      currency: 'USD',
      amountMinor: 4_900,
      planPriceId: 'price_start_month_usd_2026_10_19',
    })

    await createWorkspace('ws_usd_addon', 'USD')
    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_usd_addon',
        planCode: 'PRO',
        providerCode: 'CLOUDPAYMENTS',
        currency: 'USD',
        integrationSlotQuantity: 1,
        idempotencyKey: 'checkout-usd-addon',
        at,
      }),
    ).rejects.toMatchObject({ code: 'SLOT_PRICE_UNAVAILABLE' })
  })

  it('fails closed only for overlapping price windows in the requested currency', async () => {
    await db.insert(planPrices).values({
      id: 'price_start_overlap',
      planId: 'plan_start',
      currency: 'RUB',
      amountMinor: 301_000,
      billingPeriod: 'MONTH',
      activeFrom: '2026-10-01T00:00:01.000Z',
      activeUntil: null,
      createdAt: now.toISOString(),
    })
    await expect(checkout()).rejects.toMatchObject({ code: 'PLAN_PRICE_UNAVAILABLE' })
  })

  it('namespaces webhook replay identity by provider and keeps the first payload immutable', async () => {
    const first = await store.journalWebhook({
      providerCode: 'YOOKASSA',
      providerEventId: 'same_event',
      payloadHash: 'sha256:aaa',
      payload: { event: 'payment.succeeded' },
      eventType: 'payment.succeeded',
      occurredAt: now,
    })
    const replay = await store.journalWebhook({
      providerCode: 'YOOKASSA',
      providerEventId: 'same_event',
      payloadHash: 'sha256:changed',
      payload: { event: 'changed' },
      eventType: 'payment.succeeded',
      occurredAt: now,
    })
    const otherProvider = await store.journalWebhook({
      providerCode: 'TBANK',
      providerEventId: 'same_event',
      payloadHash: 'sha256:tbank',
      payload: { Success: true },
      eventType: 'CONFIRMED',
      occurredAt: now,
    })

    expect(first.created).toBe(true)
    expect(replay.created).toBe(false)
    expect(replay.event.payloadHash).toBe('sha256:aaa')
    expect(otherProvider.created).toBe(true)
    expect(otherProvider.event.id).not.toBe(first.event.id)
  })

  it('activates from an exact provider/currency snapshot and persists provider-scoped attempts', async () => {
    const ctx = await checkout()
    const payment = await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_pay_1',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })
    await store.applyVerifiedProviderPayment(
      {
        providerCode: 'YOOKASSA',
        providerPaymentId: 'provider_pay_1',
        providerState: 'succeeded',
        amountMinor: 299_000,
        currency: 'RUB',
        paid: true,
        paidAt: '2026-10-11T20:31:00.000Z',
        metadata: metadataFor('ws_billing_store', ctx.checkout.id),
      },
      new Date('2026-10-11T20:31:05.000Z'),
    )

    const [storedPayment] = await db.select().from(payments).where(eq(payments.id, payment.id))
    const [subscription] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_billing_store'))
    const attempts = await db
      .select()
      .from(paymentAttempts)
      .where(eq(paymentAttempts.paymentId, payment.id))

    expect(storedPayment).toMatchObject({
      status: 'SUCCEEDED',
      provider: 'YOOKASSA',
      currency: 'RUB',
      amountMinor: 299_000,
    })
    expect(subscription).toMatchObject({ status: 'ACTIVE', planId: 'plan_start', provider: 'YOOKASSA' })
    expect(attempts[0]?.providerAttemptId).toBe('YOOKASSA:provider_pay_1:succeeded')
  })

  it('allows the same external payment id under two provider namespaces', async () => {
    await createWorkspace('ws_tbank')
    const first = await checkout()
    const second = await store.createOrReuseCheckout({
      workspaceId: 'ws_tbank',
      planCode: 'START',
      providerCode: 'TBANK',
      currency: 'RUB',
      integrationSlotQuantity: 0,
      idempotencyKey: 'checkout-tbank',
      at: now,
    })

    const legacyPayment = await store.attachProviderPayment({
      checkoutId: first.checkout.id,
      providerPaymentId: 'shared_external_id',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })
    const tbankPayment = await store.attachProviderPayment({
      checkoutId: second.checkout.id,
      providerPaymentId: 'shared_external_id',
      confirmationUrl: 'https://tbank.test/payment',
      at: now,
    })

    expect(legacyPayment.provider).toBe('YOOKASSA')
    expect(tbankPayment.provider).toBe('TBANK')
    expect(await store.findPaymentByProviderId('YOOKASSA', 'shared_external_id')).toMatchObject({
      id: legacyPayment.id,
    })
    expect(await store.findPaymentByProviderId('TBANK', 'shared_external_id')).toMatchObject({
      id: tbankPayment.id,
    })
  })

  it('keeps historical RUB yearly add-ons compatible without creating USD add-on authority', async () => {
    const at = new Date('2026-10-20T09:00:00.000Z')
    const yearly = await store.createOrReuseCheckout({
      workspaceId: 'ws_billing_store',
      planCode: 'BUSINESS',
      ...legacyAuthority,
      integrationSlotQuantity: 2,
      aiRequestPackQuantity: 1,
      billingPeriod: 'YEAR',
      idempotencyKey: 'checkout-year',
      at,
    })
    expect(yearly.checkout.amountMinor).toBe(7_549_200 + 3 * 376_900)

    await store.attachProviderPayment({
      checkoutId: yearly.checkout.id,
      providerPaymentId: 'provider_pay_year',
      confirmationUrl: 'https://yookassa.test/confirm',
      at,
    })
    await store.applyVerifiedProviderPayment(
      {
        providerCode: 'YOOKASSA',
        providerPaymentId: 'provider_pay_year',
        providerState: 'succeeded',
        amountMinor: yearly.checkout.amountMinor,
        currency: 'RUB',
        paid: true,
        paidAt: '2026-10-20T09:01:00.000Z',
        metadata: metadataFor('ws_billing_store', yearly.checkout.id),
      },
      at,
    )
    const items = await db
      .select()
      .from(subscriptionItems)
      .where(eq(subscriptionItems.workspaceId, 'ws_billing_store'))
    expect(Object.fromEntries(items.map((item) => [item.type, item.quantity]))).toEqual({
      BASE_PLAN: 1,
      CRM_SLOT: 2,
      AI_REQUEST_PACK: 1,
    })
  })

  it('rejects provider, currency, amount and terminal-state mismatches', async () => {
    const ctx = await checkout()
    await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_pay_binding',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })
    const metadata = metadataFor('ws_billing_store', ctx.checkout.id)

    await expect(
      store.applyVerifiedProviderPayment(
        {
          providerCode: 'TBANK',
          providerPaymentId: 'provider_pay_binding',
          providerState: 'succeeded',
          amountMinor: 299_000,
          currency: 'RUB',
          paid: true,
          paidAt: now.toISOString(),
          metadata,
        },
        now,
      ),
    ).rejects.toBeInstanceOf(BillingStoreError)

    await expect(
      store.applyVerifiedProviderPayment(
        {
          providerCode: 'YOOKASSA',
          providerPaymentId: 'provider_pay_binding',
          providerState: 'succeeded',
          amountMinor: 299_000,
          currency: 'USD',
          paid: true,
          paidAt: now.toISOString(),
          metadata,
        },
        now,
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_AMOUNT_MISMATCH' })

    await store.applyVerifiedProviderPayment(
      {
        providerCode: 'YOOKASSA',
        providerPaymentId: 'provider_pay_binding',
        providerState: 'waiting_for_capture',
        amountMinor: 299_000,
        currency: 'RUB',
        paid: true,
        paidAt: null,
        metadata,
      },
      now,
    )
    const [subscription] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_billing_store'))
    expect(subscription!.status).toBe('NONE')
    expect(await db.select().from(paymentWebhookEvents)).toHaveLength(0)
  })
})
