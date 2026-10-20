import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BillingStoreError,
  checkoutAttempts,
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
    expect(new Set(concurrent.map((item) => item.checkout.id))).toEqual(
      new Set([first.checkout.id]),
    )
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

  it('reopens the waiting payment page for the same purchase and releases an abandoned one', async () => {
    const first = await checkout()
    await store.attachProviderPayment({
      checkoutId: first.checkout.id,
      providerPaymentId: '7001',
      confirmationUrl: 'https://pay.tbank.ru/7001',
      at: now,
    })
    const again = await store.createOrReuseCheckout({
      workspaceId: 'ws_billing_store',
      planCode: 'START',
      integrationSlotQuantity: 0,
      idempotencyKey: 'checkout-key-reload',
      at: now,
    })
    expect(again.checkout.id).toBe(first.checkout.id)
    expect(again.checkout.providerConfirmationUrl).toBe('https://pay.tbank.ru/7001')

    const business = () =>
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'BUSINESS',
        integrationSlotQuantity: 0,
        idempotencyKey: 'checkout-key-business',
        at: now,
      })
    await expect(business()).rejects.toMatchObject({ code: 'CHECKOUT_ALREADY_OPEN' })
    expect((await store.findOpenCheckout('ws_billing_store'))?.id).toBe(first.checkout.id)

    await store.releaseAbandonedCheckout({ checkoutId: first.checkout.id, at: now })
    const [payment] = await db
      .select({ status: payments.status })
      .from(payments)
      .where(eq(payments.checkoutAttemptId, first.checkout.id))
    expect(payment?.status).toBe('FAILED')
    expect((await business()).checkout.status).toBe('CREATED')
    const [sub] = await db
      .select({ status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_billing_store'))
    expect(sub?.status).not.toBe('PAST_DUE')
  })

  it('issues checkout ids that fit the 36-character T-Bank order id', async () => {
    const { checkout: created } = await checkout()
    expect(created.id).toMatch(/^chk_[0-9a-f]{32}$/)
  })

  it('does not let a checkout that never reached the provider lock the workspace', async () => {
    const stuck = await checkout()
    const retry = (key: string, at: Date) =>
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'START',
        integrationSlotQuantity: 0,
        idempotencyKey: key,
        at,
      })
    await expect(retry('checkout-key-2', now)).rejects.toMatchObject({
      code: 'CHECKOUT_ALREADY_OPEN',
    })

    await store.failCheckout({ checkoutId: stuck.checkout.id, at: now })
    const fresh = await retry('checkout-key-2', now)
    expect(fresh.checkout.status).toBe('CREATED')
    expect((await checkout()).checkout.status).toBe('FAILED')

    const later = new Date(now.getTime() + 11 * 60 * 1000)
    const afterTimeout = await retry('checkout-key-3', later)
    expect(afterTimeout.checkout.id).not.toBe(fresh.checkout.id)
    const [abandoned] = await db
      .select({ status: checkoutAttempts.status })
      .from(checkoutAttempts)
      .where(eq(checkoutAttempts.id, fresh.checkout.id))
    expect(abandoned?.status).toBe('FAILED')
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

  it('fails closed for paid slots before the approved slot price takes effect', async () => {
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

  it('keeps first webhook payload immutable while accepting semantic replay payload drift', async () => {
    const first = await store.journalWebhook({
      providerEventId: 'payment.succeeded:provider_pay_1',
      payloadHash: 'sha256:aaa',
      payload: { type: 'notification', event: 'payment.succeeded' },
      eventType: 'payment.succeeded',
      occurredAt: now,
    })
    const replay = await store.journalWebhook({
      providerEventId: 'payment.succeeded:provider_pay_1',
      payloadHash: 'sha256:changed',
      payload: { type: 'notification', event: 'payment.succeeded', changed: true },
      eventType: 'payment.succeeded',
      occurredAt: now,
    })

    expect(first.created).toBe(true)
    expect(replay.created).toBe(false)
    expect(replay.event.id).toBe(first.event.id)
    expect(replay.event.payloadHash).toBe('sha256:aaa')
    expect(replay.event.payload).toEqual({ type: 'notification', event: 'payment.succeeded' })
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
    expect(subscription).toMatchObject({
      status: 'ACTIVE',
      planId: 'plan_start',
      provider: 'YOOKASSA',
    })
    expect(new Date(subscription!.currentPeriodStart!).toISOString()).toBe(
      '2026-10-11T20:31:00.000Z',
    )
    expect(new Date(subscription!.currentPeriodEnd!).toISOString()).toBe('2026-11-11T20:31:00.000Z')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ type: 'BASE_PLAN', quantity: 1 })
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({ providerState: 'succeeded', status: 'SUCCEEDED' })
  })

  it('sells a year at once with the 10% discount and keeps it apart from monthly retries', async () => {
    const at = new Date('2026-10-20T09:00:00.000Z')
    const yearly = await store.createOrReuseCheckout({
      workspaceId: 'ws_billing_store',
      planCode: 'BUSINESS',
      integrationSlotQuantity: 2,
      aiRequestPackQuantity: 1,
      billingPeriod: 'YEAR',
      idempotencyKey: 'checkout-year',
      at,
    })
    expect(yearly.billingPeriod).toBe('YEAR')
    expect(yearly.checkout).toMatchObject({
      planPriceId: 'price_business_year_2026_10_17',
      integrationSlotPriceId: 'slot_price_year_2026_10_17',
      aiRequestPackPriceId: 'ai_pack_1000_price_year_2026_10_20',
      amountMinor: 7_549_200 + 2 * 376_900 + 1_069_200,
    })
    expect(7_549_200).toBe(Math.round(699_000 * 12 * 0.9))
    expect(376_900).toBe(Math.round(349 * 12 * 0.9) * 100)
    expect(1_069_200).toBe(Math.round(99_000 * 12 * 0.9))
    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'BUSINESS',
        integrationSlotQuantity: 2,
        aiRequestPackQuantity: 1,
        idempotencyKey: 'checkout-year',
        at,
      }),
    ).rejects.toMatchObject({ code: 'CHECKOUT_IDEMPOTENCY_CONFLICT' })
    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'BUSINESS',
        integrationSlotQuantity: 0,
        billingPeriod: 'WEEK' as never,
        idempotencyKey: 'checkout-week',
        at,
      }),
    ).rejects.toThrow(/billingPeriod/)

    await store.attachProviderPayment({
      checkoutId: yearly.checkout.id,
      providerPaymentId: 'provider_pay_year',
      confirmationUrl: 'https://yookassa.test/confirm',
      at,
    })
    await store.applyVerifiedProviderPayment(
      {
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

  it('sells extra CRMs and AI packs on Pro without a cap and turns them into enforced limits', async () => {
    const at = new Date('2026-10-20T09:00:00.000Z')
    await db
      .update(workspaces)
      .set({ expectedBusinessSources: 3 })
      .where(eq(workspaces.id, 'ws_billing_store'))
    const ctx = await store.createOrReuseCheckout({
      workspaceId: 'ws_billing_store',
      planCode: 'PRO',
      integrationSlotQuantity: 25,
      aiRequestPackQuantity: 2,
      idempotencyKey: 'checkout-addons',
      at,
    })
    expect(ctx.checkout).toMatchObject({
      integrationSlotQuantity: 25,
      integrationSlotPriceId: 'slot_price_month_2026_10_16',
      aiRequestPackQuantity: 2,
      aiRequestPackPriceId: 'ai_pack_1000_price_month_2026_10_20',
      amountMinor: 1_499_000 + 25 * 34_900 + 2 * 99_000,
    })
    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'PRO',
        integrationSlotQuantity: 25,
        aiRequestPackQuantity: 3,
        idempotencyKey: 'checkout-addons',
        at,
      }),
    ).rejects.toMatchObject({ code: 'CHECKOUT_IDEMPOTENCY_CONFLICT' })
    await expect(
      store.createOrReuseCheckout({
        workspaceId: 'ws_billing_store',
        planCode: 'BUSINESS',
        integrationSlotQuantity: 7,
        idempotencyKey: 'checkout-business-above-limit',
        at,
      }),
    ).rejects.toThrow(/exceed what plan BUSINESS allows/)

    await store.attachProviderPayment({
      checkoutId: ctx.checkout.id,
      providerPaymentId: 'provider_pay_addons',
      confirmationUrl: 'https://yookassa.test/confirm',
      at,
    })
    await store.applyVerifiedProviderPayment(
      {
        providerPaymentId: 'provider_pay_addons',
        providerState: 'succeeded',
        amountMinor: ctx.checkout.amountMinor,
        currency: 'RUB',
        paid: true,
        paidAt: '2026-10-20T09:01:00.000Z',
        metadata: { ...providerMetadata, checkout_attempt_id: ctx.checkout.id },
      },
      at,
    )

    const items = await db
      .select()
      .from(subscriptionItems)
      .where(eq(subscriptionItems.workspaceId, 'ws_billing_store'))
    expect(Object.fromEntries(items.map((item) => [item.type, item.quantity]))).toEqual({
      BASE_PLAN: 1,
      CRM_SLOT: 25,
      AI_REQUEST_PACK: 2,
    })
    const [workspace] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, 'ws_billing_store'))
    expect(workspace).toMatchObject({
      maxBusinessConnections: 35,
      expectedBusinessSources: 3,
      aiEnabled: true,
    })
  })

  it('adds CRMs and AI packs to a paid period for the days left, without moving its end', async () => {
    const paidAt = '2026-10-20T09:00:00.000Z'
    const at = new Date(paidAt)
    const pay = async (
      checkoutId: string,
      providerPaymentId: string,
      amountMinor: number,
      when: Date,
      state: 'succeeded' | 'canceled' = 'succeeded',
    ) => {
      await store.attachProviderPayment({
        checkoutId,
        providerPaymentId,
        confirmationUrl: 'https://securepay.test/confirm',
        at: when,
      })
      const [checkout] = await db
        .select()
        .from(checkoutAttempts)
        .where(eq(checkoutAttempts.id, checkoutId))
      await store.applyVerifiedProviderPayment(
        {
          provider: checkout!.provider,
          providerPaymentId,
          providerState: state,
          amountMinor,
          currency: 'RUB',
          paid: state === 'succeeded',
          paidAt: state === 'succeeded' ? when.toISOString() : null,
          metadata: { ...providerMetadata, checkout_attempt_id: checkoutId },
        },
        when,
      )
    }
    const plan = await store.createOrReuseCheckout({
      workspaceId: 'ws_billing_store',
      planCode: 'BUSINESS',
      integrationSlotQuantity: 0,
      idempotencyKey: 'checkout-business-plain',
      at,
    })
    await pay(plan.checkout.id, 'provider_pay_business', plan.checkout.amountMinor, at)
    const [paid] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_billing_store'))
    expect(paid).toMatchObject({ status: 'ACTIVE' })
    const periodEnd = paid!.currentPeriodEnd

    // Exactly half of the 31-day period is left: half of 349 + 2 × 990, rounded up to a rouble.
    const mid = new Date('2026-11-04T21:00:00.000Z')
    const addon = await store.createOrReuseAddonCheckout({
      workspaceId: 'ws_billing_store',
      integrationSlotQuantity: 1,
      aiRequestPackQuantity: 2,
      provider: 'TBANK',
      currency: 'RUB',
      idempotencyKey: 'addon-1',
      at: mid,
    })
    expect(addon.checkout).toMatchObject({
      kind: 'ADDON',
      addonPeriodEnd: new Date(periodEnd!).toISOString(),
      integrationSlotQuantity: 1,
      aiRequestPackQuantity: 2,
      amountMinor: 116_500,
    })
    expect(Math.ceil((34_900 + 2 * 99_000) / 2 / 100) * 100).toBe(116_500)

    // A declined add-on payment leaves the paid period alone.
    await pay(addon.checkout.id, 'provider_pay_addon_declined', 116_500, mid, 'canceled')
    const [afterDecline] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_billing_store'))
    expect(afterDecline).toMatchObject({ status: 'ACTIVE', currentPeriodEnd: periodEnd })

    const retry = await store.createOrReuseAddonCheckout({
      workspaceId: 'ws_billing_store',
      integrationSlotQuantity: 1,
      aiRequestPackQuantity: 2,
      provider: 'TBANK',
      currency: 'RUB',
      idempotencyKey: 'addon-2',
      at: mid,
    })
    await pay(retry.checkout.id, 'provider_pay_addon', retry.checkout.amountMinor, mid)

    const [after] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_billing_store'))
    expect(after).toMatchObject({ status: 'ACTIVE', currentPeriodEnd: periodEnd })
    const items = await db
      .select()
      .from(subscriptionItems)
      .where(eq(subscriptionItems.workspaceId, 'ws_billing_store'))
    expect(Object.fromEntries(items.map((item) => [item.type, item.quantity]))).toEqual({
      BASE_PLAN: 1,
      CRM_SLOT: 1,
      AI_REQUEST_PACK: 2,
    })
    const [workspace] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, 'ws_billing_store'))
    expect(workspace?.maxBusinessConnections).toBe(4)

    // Business allows at most +3 packs in total, so two more would outgrow the plan.
    await expect(
      store.createOrReuseAddonCheckout({
        workspaceId: 'ws_billing_store',
        integrationSlotQuantity: 0,
        aiRequestPackQuantity: 2,
        provider: 'TBANK',
        currency: 'RUB',
        idempotencyKey: 'addon-3',
        at: mid,
      }),
    ).rejects.toThrow(/exceed what plan BUSINESS allows/)
    const last = await store.createOrReuseAddonCheckout({
      workspaceId: 'ws_billing_store',
      integrationSlotQuantity: 0,
      aiRequestPackQuantity: 1,
      provider: 'TBANK',
      currency: 'RUB',
      idempotencyKey: 'addon-4',
      at: mid,
    })
    await pay(last.checkout.id, 'provider_pay_addon_last', last.checkout.amountMinor, mid)
    const [ai] = await db
      .select()
      .from(subscriptionItems)
      .where(
        and(
          eq(subscriptionItems.workspaceId, 'ws_billing_store'),
          eq(subscriptionItems.type, 'AI_REQUEST_PACK'),
        ),
      )
    expect(ai?.quantity).toBe(3)
  })

  it('refuses add-ons without a paid period', async () => {
    await expect(
      store.createOrReuseAddonCheckout({
        workspaceId: 'ws_billing_store',
        integrationSlotQuantity: 0,
        aiRequestPackQuantity: 1,
        provider: 'TBANK',
        currency: 'RUB',
        idempotencyKey: 'addon-unpaid',
        at: new Date('2026-10-20T09:00:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_NOT_ACTIVE' })
  })

  it('lowers the limit to the paid plan and keeps operator-granted workspaces unlimited', async () => {
    const at = new Date('2026-10-20T09:00:00.000Z')
    const pay = async (workspaceId: string, key: string) => {
      const ctx = await store.createOrReuseCheckout({
        workspaceId,
        planCode: 'START',
        integrationSlotQuantity: 0,
        idempotencyKey: key,
        at,
      })
      await store.attachProviderPayment({
        checkoutId: ctx.checkout.id,
        providerPaymentId: `provider_${key}`,
        confirmationUrl: 'https://yookassa.test/confirm',
        at,
      })
      await store.applyVerifiedProviderPayment(
        {
          providerPaymentId: `provider_${key}`,
          providerState: 'succeeded',
          amountMinor: ctx.checkout.amountMinor,
          currency: 'RUB',
          paid: true,
          paidAt: at.toISOString(),
          metadata: { checkout_attempt_id: ctx.checkout.id, workspace_id: workspaceId },
        },
        at,
      )
      const [row] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
      return row!
    }

    await db
      .update(workspaces)
      .set({ expectedBusinessSources: 3 })
      .where(eq(workspaces.id, 'ws_billing_store'))
    expect(await pay('ws_billing_store', 'start-plan')).toMatchObject({
      maxBusinessConnections: 1,
      expectedBusinessSources: 1,
    })

    await db.insert(workspaces).values({
      id: 'ws_operator',
      name: 'Operator',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      maxBusinessConnections: 2_147_483_647,
    })
    expect((await pay('ws_operator', 'operator-plan')).maxBusinessConnections).toBe(2_147_483_647)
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
