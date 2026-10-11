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
    integrationSlotQuantity: 0,
    idempotencyKey: 'checkout-key-1',
    at: now,
  })
}

describe('DrizzleBillingStore', () => {
  it('creates a canonical base-plan checkout and reuses the same idempotent request', async () => {
    const first = await checkout()
    const second = await checkout()
    const concurrent = await Promise.all([checkout(), checkout(), checkout()])

    expect(first.checkout.id).toBe(second.checkout.id)
    expect(new Set(concurrent.map((item) => item.checkout.id))).toEqual(new Set([first.checkout.id]))
    expect(first.checkout.amountMinor).toBe(299_000)
    expect(first.checkout.integrationSlotQuantity).toBe(0)
    expect(first.subscription.status).toBe('NONE')

    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'BUSINESS',
        integrationSlotQuantity: 0,
        idempotencyKey: 'checkout-key-1',
        at: now,
      }),
    ).rejects.toMatchObject({ code: 'CHECKOUT_IDEMPOTENCY_CONFLICT' })
  })

  it('fails closed when canonical plan-price windows overlap', async () => {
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

  it('fails closed for paid slots while the canonical slot-price table is intentionally empty', async () => {
    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'START',
        integrationSlotQuantity: 1,
        idempotencyKey: 'checkout-slot',
        at: now,
      }),
    ).rejects.toMatchObject({ code: 'SLOT_PRICE_UNAVAILABLE' })
  })

  it('journals webhook identity before mutation and rejects identity/payload collisions', async () => {
    const first = await store.journalWebhook({
      providerEventId: 'payment.succeeded:provider_pay_1',
      payloadHash: 'sha256:aaa',
      payload: { type: 'notification', event: 'payment.succeeded' },
      eventType: 'payment.succeeded',
      occurredAt: now,
    })
    const replay = await store.journalWebhook({
      providerEventId: 'payment.succeeded:provider_pay_1',
      payloadHash: 'sha256:aaa',
      payload: { type: 'notification', event: 'payment.succeeded' },
      eventType: 'payment.succeeded',
      occurredAt: now,
    })

    expect(first.created).toBe(true)
    expect(replay.created).toBe(false)
    expect(replay.event.id).toBe(first.event.id)
    await expect(
      store.journalWebhook({
        providerEventId: 'payment.succeeded:provider_pay_1',
        payloadHash: 'sha256:changed',
        payload: { type: 'notification', event: 'payment.succeeded', changed: true },
        eventType: 'payment.succeeded',
        occurredAt: now,
      }),
    ).rejects.toMatchObject({ code: 'WEBHOOK_EVENT_CONFLICT' })
  })

  it('activates the subscription only from a verified succeeded provider snapshot', async () => {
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

    expect(storedPayment).toMatchObject({ status: 'SUCCEEDED', amountMinor: 299_000 })
    expect(subscription).toMatchObject({ status: 'ACTIVE', planId: 'plan_start', provider: 'YOOKASSA' })
    expect(new Date(subscription!.currentPeriodStart!).toISOString()).toBe(
      '2026-10-11T20:31:00.000Z',
    )
    expect(new Date(subscription!.currentPeriodEnd!).toISOString()).toBe(
      '2026-11-11T20:31:00.000Z',
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ type: 'BASE_PLAN', quantity: 1 })
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({ providerState: 'succeeded', status: 'SUCCEEDED' })
  })

  it('rejects mismatched provider metadata and succeeded state without provider capture time', async () => {
    const ctx = await checkout()
    await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_pay_binding',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })

    await expect(
      store.applyVerifiedProviderPayment(
        {
          providerPaymentId: 'provider_pay_binding',
          providerState: 'succeeded',
          amountMinor: 299_000,
          currency: 'RUB',
          paid: true,
          paidAt: now.toISOString(),
          metadata: { checkout_attempt_id: ctx.checkout.id, workspace_id: 'ws_other' },
        },
        now,
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_PAYMENT_CONFLICT' })

    await expect(
      store.applyVerifiedProviderPayment(
        {
          providerPaymentId: 'provider_pay_binding',
          providerState: 'succeeded',
          amountMinor: 299_000,
          currency: 'RUB',
          paid: true,
          paidAt: null,
          metadata: { ...providerMetadata, checkout_attempt_id: ctx.checkout.id },
        },
        now,
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_PAYMENT_CONFLICT' })
  })

  it('does not activate a subscription for pending, waiting-for-capture, canceled or amount mismatch', async () => {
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

    await expect(
      store.applyVerifiedProviderPayment(
        {
          providerPaymentId: 'provider_pay_2',
          providerState: 'succeeded',
          amountMinor: 1,
          currency: 'RUB',
          paid: true,
          paidAt: now.toISOString(),
          metadata,
        },
        now,
      ),
    ).rejects.toBeInstanceOf(BillingStoreError)

    await store.applyVerifiedProviderPayment(
      {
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
