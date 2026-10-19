import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BillingStoreError,
  checkoutAttempts,
  createPgliteDb,
  DrizzleBillingStore,
  integrationSlotPrices,
  paymentWebhookEvents,
  payments,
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
const now = new Date('2026-10-11T21:30:00.000Z')
const legacyAuthority = { providerCode: 'YOOKASSA' as const, currency: 'RUB' as const }

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  store = new DrizzleBillingStore(db as unknown as AeraDatabase)
  await db.insert(workspaces).values({
    id: 'ws_payment_security',
    name: 'Payment Security',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
  await db.insert(workspaceMemberships).values({
    id: 'mem_payment_security',
    workspaceId: 'ws_payment_security',
    userId: 'user_owner',
    role: 'owner',
    status: 'active',
    joinedAt: now.toISOString(),
    createdAt: now.toISOString(),
  })
})

afterEach(async () => close())

async function checkout(key = 'security-key') {
  return store.createOrReuseCheckout({
    workspaceId: 'ws_payment_security',
    planCode: 'START',
    ...legacyAuthority,
    integrationSlotQuantity: 0,
    idempotencyKey: key,
    at: now,
  })
}

function verifiedSucceeded(checkoutId: string) {
  return {
    providerCode: 'YOOKASSA' as const,
    providerPaymentId: 'provider_security_1',
    providerState: 'succeeded' as const,
    amountMinor: 299_000,
    currency: 'RUB' as const,
    paid: true,
    paidAt: '2026-10-11T21:31:00.000Z',
    metadata: {
      checkout_attempt_id: checkoutId,
      workspace_id: 'ws_payment_security',
    },
  }
}

describe('DrizzleBillingStore payment application hardening', () => {
  it('binds one checkout to exactly one provider payment id', async () => {
    const ctx = await checkout()
    const first = await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_security_1',
      confirmationUrl: 'https://yookassa.test/confirm/1',
      at: now,
    })

    await expect(
      store.attachProviderPayment({
        checkoutId: ctx.checkout.id,
        providerPaymentId: 'provider_security_2',
        confirmationUrl: 'https://yookassa.test/confirm/2',
        at: now,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_PAYMENT_CONFLICT' })

    const rows = await db.select().from(payments)
    const [storedCheckout] = await db
      .select()
      .from(checkoutAttempts)
      .where(eq(checkoutAttempts.id, ctx.checkout.id))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(first.id)
    expect(storedCheckout?.providerCheckoutId).toBe('provider_security_1')
  })

  it('never regresses a succeeded payment or checkout back to pending/canceled', async () => {
    const ctx = await checkout()
    await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_security_1',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })
    await store.applyVerifiedProviderPayment(
      verifiedSucceeded(ctx.checkout.id),
      new Date('2026-10-11T21:31:05.000Z'),
    )

    await expect(
      store.applyVerifiedProviderPayment(
        {
          ...verifiedSucceeded(ctx.checkout.id),
          providerState: 'canceled',
          paid: false,
          paidAt: null,
        },
        new Date('2026-10-11T21:32:00.000Z'),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_PAYMENT_CONFLICT' })
    await expect(
      store.applyVerifiedProviderPayment(
        {
          ...verifiedSucceeded(ctx.checkout.id),
          providerState: 'pending',
          paid: false,
          paidAt: null,
        },
        new Date('2026-10-11T21:33:00.000Z'),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_PAYMENT_CONFLICT' })

    const [payment] = await db
      .select()
      .from(payments)
      .where(eq(payments.providerPaymentId, 'provider_security_1'))
    const [storedCheckout] = await db
      .select()
      .from(checkoutAttempts)
      .where(eq(checkoutAttempts.id, ctx.checkout.id))
    const [subscription] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_payment_security'))
    expect(payment?.status).toBe('SUCCEEDED')
    expect(storedCheckout?.status).toBe('SUCCEEDED')
    expect(subscription?.status).toBe('ACTIVE')
  })

  it('does not let a late failed handler overwrite an already processed webhook journal', async () => {
    const journal = await store.journalWebhook({
      providerCode: 'YOOKASSA',
      providerEventId: 'payment.succeeded:provider_security_1',
      payloadHash: 'sha256:first',
      payload: { type: 'notification', event: 'payment.succeeded' },
      eventType: 'payment.succeeded',
      occurredAt: now,
    })
    await store.markWebhookProcessed(journal.event.id, now)
    await store.markWebhookFailed(journal.event.id, 'late_failure', new Date(now.getTime() + 1_000))

    const [event] = await db
      .select()
      .from(paymentWebhookEvents)
      .where(eq(paymentWebhookEvents.id, journal.event.id))
    expect(event?.status).toBe('PROCESSED')
    expect(event?.failureCode).toBeNull()
  })

  it('removes stale paid CRM-slot items when a verified checkout buys zero add-on slots', async () => {
    const ctx = await checkout()
    await db.insert(integrationSlotPrices).values({
      id: 'slot_price_historical',
      unitSlots: 1,
      currency: 'RUB',
      amountMinor: 100_000,
      billingPeriod: 'MONTH',
      activeFrom: '2026-09-01T00:00:00.000Z',
      activeUntil: '2026-10-01T00:00:00.000Z',
      createdAt: '2026-09-01T00:00:00.000Z',
    })
    await db.insert(subscriptionItems).values({
      id: 'sit_old_slot',
      workspaceId: 'ws_payment_security',
      subscriptionId: ctx.subscription.id,
      type: 'CRM_SLOT',
      planPriceId: null,
      integrationSlotPriceId: 'slot_price_historical',
      quantity: 2,
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
    })
    await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_security_1',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })
    await store.applyVerifiedProviderPayment(
      verifiedSucceeded(ctx.checkout.id),
      new Date('2026-10-11T21:31:05.000Z'),
    )

    const items = await db
      .select()
      .from(subscriptionItems)
      .where(eq(subscriptionItems.subscriptionId, ctx.subscription.id))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ type: 'BASE_PLAN', quantity: 1 })
  })

  it('rejects payment application when checkout/provider binding is inconsistent', async () => {
    const ctx = await checkout()
    await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_security_1',
      confirmationUrl: 'https://yookassa.test/confirm',
      at: now,
    })
    await db
      .update(checkoutAttempts)
      .set({ providerCheckoutId: 'provider_tampered' })
      .where(eq(checkoutAttempts.id, ctx.checkout.id))

    await expect(
      store.applyVerifiedProviderPayment(verifiedSucceeded(ctx.checkout.id), now),
    ).rejects.toBeInstanceOf(BillingStoreError)
  })
})
