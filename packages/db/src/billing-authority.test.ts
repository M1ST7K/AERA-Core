import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  aiRequestPackPrices,
  checkoutAttempts,
  connections,
  createPgliteDb,
  integrationSlotPrices,
  paymentWebhookEvents,
  planPrices,
  plans,
  subscriptions,
  syncJobs,
  workspaceMemberships,
  workspaces,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
const at = new Date(Date.now() - 2 * 86_400_000).toISOString()

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
})

afterEach(async () => {
  await close()
})

async function createOwnedWorkspace(id: string, userId: string) {
  await db.insert(workspaces).values({
    id,
    name: id,
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
  await db.insert(workspaceMemberships).values({
    id: `mem_${id}`,
    workspaceId: id,
    userId,
    role: 'owner',
    status: 'active',
    joinedAt: at,
    createdAt: at,
  })
}

async function activateTrial(workspaceId: string) {
  const connectionId = `conn_${workspaceId}`
  const jobId = `job_${workspaceId}`
  await db.insert(connections).values({
    id: connectionId,
    workspaceId,
    kind: 'business',
    position: 1,
    providerKey: 'mock-crm',
    providerVersion: '1',
    displayName: connectionId,
    accountDescriptor: connectionId,
    category: 'crm',
    capabilities: {},
    status: 'healthy',
    createdAt: at,
  })
  await db.insert(syncJobs).values({
    id: jobId,
    workspaceId,
    connectionId,
    kind: 'initial',
    state: 'running',
    startedAt: at,
  })
  await db
    .update(syncJobs)
    .set({
      state: 'succeeded',
      recordsFetched: 3,
      recordsNormalized: 3,
      finishedAt: at,
    })
    .where(eq(syncJobs.id, jobId))
}

describe('billing authority persistence', () => {
  it('seeds the approved RUB and USD base catalog without seeding unapproved add-ons', async () => {
    const catalog = await db.select().from(plans)
    expect(catalog.map((plan) => plan.code).sort()).toEqual(['BUSINESS', 'PRO', 'START'])

    const prices = await db.select().from(planPrices)
    const byCurrencyPeriod = (currency: 'RUB' | 'USD', period: string) =>
      Object.fromEntries(
        prices
          .filter((price) => price.currency === currency && price.billingPeriod === period)
          .map((price) => [price.planId, price.amountMinor]),
      )
    expect(prices).toHaveLength(12)
    expect(byCurrencyPeriod('RUB', 'MONTH')).toEqual({
      plan_start: 299_000,
      plan_business: 699_000,
      plan_pro: 1_499_000,
    })
    expect(byCurrencyPeriod('RUB', 'YEAR')).toEqual({
      plan_start: 3_229_200,
      plan_business: 7_549_200,
      plan_pro: 16_189_200,
    })
    expect(byCurrencyPeriod('USD', 'MONTH')).toEqual({
      plan_start: 4_900,
      plan_business: 11_900,
      plan_pro: 24_900,
    })
    expect(byCurrencyPeriod('USD', 'YEAR')).toEqual({
      plan_start: 52_920,
      plan_business: 128_520,
      plan_pro: 268_920,
    })

    const addonPrices = (
      rows: { currency: string; billingPeriod: string; amountMinor: number }[],
    ) => rows.map((price) => [price.currency, price.billingPeriod, price.amountMinor]).sort()
    expect(addonPrices(await db.select().from(integrationSlotPrices))).toEqual([
      ['RUB', 'MONTH', 34_900],
      ['RUB', 'YEAR', 376_900],
    ])
    expect(addonPrices(await db.select().from(aiRequestPackPrices))).toEqual([
      ['RUB', 'MONTH', 34_900],
      ['RUB', 'MONTH', 99_000],
      ['RUB', 'YEAR', 1_069_200],
      ['RUB', 'YEAR', 376_900],
    ])

    await expect(
      db.insert(planPrices).values({
        id: 'price_start_week',
        planId: 'plan_start',
        currency: 'RUB',
        amountMinor: 100_000,
        billingPeriod: 'WEEK' as never,
        activeFrom: '2026-10-17T00:00:00.000Z',
      }),
    ).rejects.toThrow()
    await expect(
      db.insert(planPrices).values({
        id: 'price_start_eur',
        planId: 'plan_start',
        currency: 'EUR' as never,
        amountMinor: 4_900,
        billingPeriod: 'MONTH',
        activeFrom: '2026-10-19T00:00:00.000Z',
      }),
    ).rejects.toThrow()
  })

  it('mirrors historical TrialGrant into one TRIALING subscription without making it access authority', async () => {
    await createOwnedWorkspace('ws_trial_billing', 'user_trial_billing')
    await activateTrial('ws_trial_billing')

    const rows = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_trial_billing'))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'TRIALING', planId: null })
    expect(new Date(rows[0]!.trialStart!).toISOString()).toBe(at)
  })

  it('allows base-only checkout, rejects unpriced slots, and enforces one open checkout', async () => {
    await createOwnedWorkspace('ws_checkout', 'user_checkout')
    const [price] = await db
      .select()
      .from(planPrices)
      .where(
        and(
          eq(planPrices.planId, 'plan_start'),
          eq(planPrices.currency, 'RUB'),
          eq(planPrices.billingPeriod, 'MONTH'),
        ),
      )

    await expect(
      db.insert(checkoutAttempts).values({
        id: 'checkout_unpriced_slot',
        workspaceId: 'ws_checkout',
        provider: 'YOOKASSA',
        idempotencyKey: 'idem-unpriced',
        requestFingerprint: 'fingerprint-unpriced',
        status: 'FAILED',
        planPriceId: price!.id,
        integrationSlotQuantity: 1,
        amountMinor: price!.amountMinor,
        currency: 'RUB',
      }),
    ).rejects.toThrow()

    await db.insert(checkoutAttempts).values({
      id: 'checkout_1',
      workspaceId: 'ws_checkout',
      provider: 'YOOKASSA',
      idempotencyKey: 'idem-1',
      requestFingerprint: 'fingerprint-1',
      status: 'CREATED',
      planPriceId: price!.id,
      integrationSlotQuantity: 0,
      amountMinor: price!.amountMinor,
      currency: 'RUB',
    })

    await expect(
      db.insert(checkoutAttempts).values({
        id: 'checkout_2',
        workspaceId: 'ws_checkout',
        provider: 'TBANK',
        idempotencyKey: 'idem-2',
        requestFingerprint: 'fingerprint-2',
        status: 'PROVIDER_PENDING',
        planPriceId: price!.id,
        integrationSlotQuantity: 0,
        amountMinor: price!.amountMinor,
        currency: 'RUB',
      }),
    ).rejects.toThrow()
  })

  it('keeps provider event identity/payload immutable while allowing processing status changes', async () => {
    await db.insert(paymentWebhookEvents).values({
      id: 'evt_1',
      provider: 'YOOKASSA',
      providerEventId: 'provider_evt_1',
      payloadHash: 'sha256:abc',
      payload: { type: 'payment.succeeded', paymentId: 'provider_payment_1' },
      status: 'RECEIVED',
      eventType: 'payment.succeeded',
      occurredAt: at,
    })

    await expect(
      db
        .update(paymentWebhookEvents)
        .set({ status: 'PROCESSED', processedAt: at })
        .where(eq(paymentWebhookEvents.id, 'evt_1')),
    ).resolves.toBeDefined()
    await expect(
      db
        .update(paymentWebhookEvents)
        .set({ payloadHash: 'sha256:changed' })
        .where(eq(paymentWebhookEvents.id, 'evt_1')),
    ).rejects.toThrow()
    await expect(
      db.delete(paymentWebhookEvents).where(eq(paymentWebhookEvents.id, 'evt_1')),
    ).rejects.toThrow()
  })
})
