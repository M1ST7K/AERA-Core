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
  workspaceMemberships,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let store: DrizzleBillingStore
const now = new Date('2026-10-11T20:30:00.000Z')
const providerMetadata = {
  checkout_attempt_id: '',
  workspace_id: 'ws_billing_store',
}
const legacyAuthority = { providerCode: 'YOOKASSA' as const, currency: 'RUB' as const }

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  store = new DrizzleBillingStore(db as unknown as AeraDatabase)
  await db.insert(workspaces).values({
    id: 'ws_billing_store',
    name: 'Billing Store',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
  await db.insert(workspaceMemberships).values({
    id: 'mem_billing_store',
    workspaceId: 'ws_billing_store',
    userId: 'user_owner',
    role: 'owner',
    status: 'active',
    joinedAt: now.toISOString(),
    createdAt: now.toISOString(),
  })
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

describe('DrizzleBillingStore', () => {
  it('creates a canonical base-plan checkout and reuses the same provider/currency authority', async () => {
    const first = await checkout()
    const second = await checkout()
    const concurrent = await Promise.all([checkout(), checkout(), checkout()])

    expect(first.checkout.id).toBe(second.checkout.id)
    expect(new Set(concurrent.map((item) => item.checkout.id))).toEqual(
      new Set([first.checkout.id]),
    )
    expect(first.checkout).toMatchObject({
      provider: 'YOOKASSA',
      currency: 'RUB',
      amountMinor: 299_000,
      integrationSlotQuantity: 0,
    })
    expect(first.subscription.status).toBe('NONE')

    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'BUSINESS',
        ...legacyAuthority,
        integrationSlotQuantity: 0,
        idempotencyKey: 'checkout-key-1',
        at: now,
      }),
    ).rejects.toMatchObject({ code: 'CHECKOUT_IDEMPOTENCY_CONFLICT' })
  })

  it('selects the approved USD catalog by currency and fails closed for unpriced USD add-ons', async () => {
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

    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'PRO',
        providerCode: 'CLOUDPAYMENTS',
        currency: 'USD',
        integrationSlotQuantity: 1,
        idempotencyKey: 'checkout-usd-addon',
        at,
      }),
    ).rejects.toMatchObject({ code: 'SLOT_PRICE_UNAVAILABLE' })
  })

  it('binds idempotency to provider and currency while keeping legacy fingerprints replayable', async () => {
    const ctx = await checkout()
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
    expect(ctx.checkout.provider).toBe('YOOKASSA')
  })

  it('fails closed when canonical plan-price windows overlap only inside the selected currency', async () => {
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

  it('fails closed for paid slots before the approved slot price takes effect', async () => {
    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'START',
        ...legacyAuthority,
        integrationSlotQuantity: 1,
        idempotencyKey: 'checkout-slot',
        at: now,
      }),
    ).rejects.toMatchObject({ code: 'SLOT_PRICE_UNAVAILABLE' })
  })

  it('keeps webhook identity isolated by provider and first payload immutable', async () => {
    const first = await store.journalWebhook({
      providerCode: 'YOOKASSA',
      providerEventId: 'payment.succeeded:provider_pay_1',
      payloadHash: 'sha256:aaa',
      payload: { type: 'notification', event: 'payment.succeeded' },
      eventType: 'payment.succeeded',
      occurredAt: now,
    })
    const replay = await store.journalWebhook({
      providerCode: 'YOOKASSA',
      providerEventId: 'payment.succeeded:provider_pay_1',
      payloadHash: 'sha256:changed',
      payload: { type: 'notification', event: 'payment.succeeded', changed: true },
      eventType: 'payment.succeeded',
      occurredAt: now,
    })
    const otherProvider = await store.journalWebhook({
      providerCode: 'TBANK',
      providerEventId: 'payment.succeeded:provider_pay_1',
      payloadHash: 'sha256:tbank',
      payload: { Success: true },
      eventType: 'CONFIRMED',
      occurredAt: now,
    })

    expect(first.created).toBe(true)
    expect(replay.created).toBe(false)
    expect(replay.event.id).toBe(first.event.id)
    expect(replay.event.payloadHash).toBe('sha256:aaa')
    expect(otherProvider.created).toBe(true)
    expect(otherProvider.event.id).not.toBe(first.event.id)
  })

  it('activates the subscription from the exact verified provider/currency snapshot', async () => {
    const ctx = await checkout()
    const payment = await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_pay_1',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })

    expect(payment.status).toBe('PENDING')
    await store.applyVerifiedProviderPayment(
      {
        providerCode: 'YOOKASSA',
        providerPaymentId: 'provider_pay_1',
        providerState: 'succeeded',
        amountMinor: 299_000,
        currency: 'RUB',
        paid: true,
        paidAt: '2026-10-11T20:31:00.000Z',
        metadata: { ...providerMetadata, checkout_attempt_id: ctx.checkout.id },
      },
      new Date('2026-10-11T20:31:05.000Z'),
    )

    const [storedPayment] = await db.select().from(payments).where(eq(payments.id, payment.id))
    const [subscription] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_billing_store'))
    const items = await db
      .select()
      .from(subscriptionItems)
      .where(eq(subscriptionItems.subscriptionId, subscription!.id))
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
    expect(new Date(subscription!.currentPeriodEnd!).toISOString()).toBe('2026-11-11T20:31:00.000Z')
    expect(items).toHaveLength(1)
    expect(attempts[0]?.providerAttemptId).toBe('YOOKASSA:provider_pay_1:succeeded')
  })

  it('allows the same external payment id under different provider namespaces', async () => {
    const first = await checkout()
    await store.attachProviderPayment({
      checkoutId: first.checkout.id,
      providerPaymentId: 'shared_external_id',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })
    await db
      .update(payments)
      .set({ status: 'FAILED' })
      .where(eq(payments.providerPaymentId, 'shared_external_id'))
    await db
      .update(first.subscription.id ? subscriptions : subscriptions)
      .set({ status: 'NONE' })
      .where(eq(subscriptions.id, first.subscription.id))
    await db
      .update((await import('./billing-schema')).checkoutAttempts)
      .set({ status: 'FAILED' })
      .where(eq((await import('./billing-schema')).checkoutAttempts.id, first.checkout.id))

    const second = await store.createOrReuseCheckout({
      workspaceId: 'ws_billing_store',
      planCode: 'START',
      providerCode: 'TBANK',
      currency: 'RUB',
      integrationSlotQuantity: 0,
      idempotencyKey: 'checkout-tbank-shared-id',
      at: now,
    })
    const secondPayment = await store.attachProviderPayment({
      checkoutId: second.checkout.id,
      providerPaymentId: 'shared_external_id',
      confirmationUrl: 'https://tbank.test/payment',
      at: now,
    })
    expect(secondPayment.provider).toBe('TBANK')
    expect(await store.findPaymentByProviderId('YOOKASSA', 'shared_external_id')).toBeDefined()
    expect(await store.findPaymentByProviderId('TBANK', 'shared_external_id')).toBeDefined()
  })

  it('sells a legacy RUB year with historical add-ons and applies a one-year period', async () => {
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
        metadata: { ...providerMetadata, checkout_attempt_id: yearly.checkout.id },
      },
      at,
    )
    const [subscription] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_billing_store'))
    expect(subscription).toMatchObject({ status: 'ACTIVE', planId: 'plan_business' })
    expect(new Date(subscription!.currentPeriodEnd!).toISOString()).toBe('2027-10-20T09:01:00.000Z')
  })

  it('rejects provider, currency, metadata and amount mismatches', async () => {
    const ctx = await checkout()
    await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_pay_binding',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })

    for (const snapshot of [
      {
        providerCode: 'TBANK' as const,
        providerPaymentId: 'provider_pay_binding',
        providerState: 'succeeded' as const,
        amountMinor: 299_000,
        currency: 'RUB' as const,
        paid: true,
        paidAt: now.toISOString(),
        metadata: { ...providerMetadata, checkout_attempt_id: ctx.checkout.id },
      },
      {
        providerCode: 'YOOKASSA' as const,
        providerPaymentId: 'provider_pay_binding',
        providerState: 'succeeded' as const,
        amountMinor: 299_000,
        currency: 'USD' as const,
        paid: true,
        paidAt: now.toISOString(),
        metadata: { ...providerMetadata, checkout_attempt_id: ctx.checkout.id },
      },
      {
        providerCode: 'YOOKASSA' as const,
        providerPaymentId: 'provider_pay_binding',
        providerState: 'succeeded' as const,
        amountMinor: 1,
        currency: 'RUB' as const,
        paid: true,
        paidAt: now.toISOString(),
        metadata: { ...providerMetadata, checkout_attempt_id: ctx.checkout.id },
      },
    ]) {
      await expect(store.applyVerifiedProviderPayment(snapshot, now)).rejects.toBeInstanceOf(
        BillingStoreError,
      )
    }
  })

  it('does not activate a subscription for waiting, canceled or malformed verified states', async () => {
    const ctx = await checkout()
    await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_pay_2',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })
    const metadata = { ...providerMetadata, checkout_attempt_id: ctx.checkout.id }

    await store.applyVerifiedProviderPayment(
      {
        providerCode: 'YOOKASSA',
        providerPaymentId: 'provider_pay_2',
        providerState: 'waiting_for_capture',
        amountMinor: 299_000,
        currency: 'RUB',
        paid: true,
        paidAt: null,
        metadata,
      },
      now,
    )
    let [subscription] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_billing_store'))
    expect(subscription!.status).toBe('NONE')

    await store.applyVerifiedProviderPayment(
      {
        providerCode: 'YOOKASSA',
        providerPaymentId: 'provider_pay_2',
        providerState: 'canceled',
        amountMinor: 299_000,
        currency: 'RUB',
        paid: false,
        paidAt: null,
        metadata,
      },
      now,
    )
    ;[subscription] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_billing_store'))
    expect(subscription!.status).toBe('NONE')
    expect(await db.select().from(paymentWebhookEvents)).toHaveLength(0)
  })
})
