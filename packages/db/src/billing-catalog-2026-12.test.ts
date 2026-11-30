import { and, eq, isNull } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  activateAera2Catalog,
  activateRepricedCatalog,
  readOnSaleCatalog,
} from './billing-catalog-activation'
import { DrizzleAiRequestMeter } from './billing-reader'
import { planPrices, subscriptionItems, subscriptions } from './billing-schema'
import { DrizzleBillingStore } from './billing-store'
import { workspaces } from './schema'
import { createPgliteDb, type AeraDatabase } from './index'

let db: Awaited<ReturnType<typeof createPgliteDb>>['db']
let close: () => Promise<void>
let store: DrizzleBillingStore

const START_LIST = '2026-12-01T00:00:00.000Z'

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  store = new DrizzleBillingStore(db as unknown as AeraDatabase)
  for (const id of ['ws_old', 'ws_new'])
    await db.insert(workspaces).values({
      id,
      name: id,
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    })
})
afterEach(async () => close())

async function buyAndPay(input: {
  workspaceId: string
  planCode: 'START' | 'BUSINESS' | 'PRO'
  at: Date
  key: string
  aiRequestPackQuantity?: number
}) {
  const ctx = await store.createOrReuseCheckout({
    workspaceId: input.workspaceId,
    planCode: input.planCode,
    integrationSlotQuantity: 0,
    aiRequestPackQuantity: input.aiRequestPackQuantity ?? 0,
    idempotencyKey: input.key,
    at: input.at,
  })
  await store.attachProviderPayment({
    checkoutId: ctx.checkout.id,
    providerPaymentId: `pay_${input.key}`,
    confirmationUrl: 'https://provider.test/confirm',
    at: input.at,
  })
  await store.applyVerifiedProviderPayment(
    {
      providerPaymentId: `pay_${input.key}`,
      providerState: 'succeeded',
      amountMinor: ctx.checkout.amountMinor,
      currency: 'RUB',
      paid: true,
      paidAt: input.at.toISOString(),
      metadata: { checkout_attempt_id: ctx.checkout.id, workspace_id: input.workspaceId },
    },
    input.at,
  )
  return ctx
}

async function workspaceLimits(id: string) {
  const [row] = await db
    .select({ maxUsers: workspaces.maxUsers, sources: workspaces.maxBusinessConnections })
    .from(workspaces)
    .where(eq(workspaces.id, id))
  return row!
}

describe('2026-12 price list', () => {
  it('opens the approved RUB rows, closes the old RUB plan rows, keeps USD, and is repeatable', async () => {
    const result = await activateRepricedCatalog(db, START_LIST)
    expect(result).toMatchObject({ planPricesAdded: 6, aiPackPricesAdded: 6, legacyRowsClosed: 6 })

    const open = await db
      .select()
      .from(planPrices)
      .where(and(eq(planPrices.currency, 'RUB'), isNull(planPrices.activeUntil)))
    expect(open.every((row) => row.catalogVersion === '2026-12')).toBe(true)
    expect(open.map((row) => row.amountMinor).sort((a, b) => a - b)).toEqual([
      149_000, 499_000, 1_199_000, 1_430_400, 4_790_400, 11_510_400,
    ])

    const rub = await readOnSaleCatalog(db, new Date('2026-12-02T00:00:00.000Z'), 'RUB')
    expect(rub).toMatchObject({
      version: '2026-12',
      plans: [
        { code: 'START', monthlyMinor: 149_000 },
        { code: 'BUSINESS', monthlyMinor: 499_000 },
        { code: 'PRO', monthlyMinor: 1_199_000 },
      ],
      packs: [
        { credits: 500, monthlyMinor: 99_000, yearlyMinor: 1_188_000 },
        { credits: 2_000, monthlyMinor: 299_000, yearlyMinor: 3_588_000 },
        { credits: 5_000, monthlyMinor: 699_000, yearlyMinor: 8_388_000 },
      ],
    })
    const usd = await readOnSaleCatalog(db, new Date('2026-12-02T00:00:00.000Z'), 'USD')
    expect(usd?.version).toBe('2026-10')

    expect(await activateRepricedCatalog(db, START_LIST)).toMatchObject({
      planPricesAdded: 0,
      aiPackPricesAdded: 0,
      legacyRowsClosed: 0,
    })
    // Only one new list can be on sale at a time.
    await expect(activateAera2Catalog(db, '2026-12-05T00:00:00.000Z')).rejects.toThrow(
      'already on sale',
    )
  })

  it('replaces an open 2026-11 list (production state) instead of refusing to start', async () => {
    await activateAera2Catalog(db, '2026-11-18T06:06:36.000Z')
    const result = await activateRepricedCatalog(db, '2026-11-28T10:30:00.000Z')
    expect(result.planPricesAdded).toBeGreaterThan(0)
    const open = await db
      .select()
      .from(planPrices)
      .where(and(eq(planPrices.currency, 'RUB'), isNull(planPrices.activeUntil)))
    expect(open.length).toBeGreaterThan(0)
    expect(open.every((row) => row.catalogVersion === '2026-12')).toBe(true)
    const closed = await db
      .select()
      .from(planPrices)
      .where(and(eq(planPrices.currency, 'RUB'), eq(planPrices.catalogVersion, '2026-11')))
    // 2026-11 rows are closed at the switch, never changed: their subscribers keep them.
    expect(
      closed.every(
        (row) =>
          row.activeUntil !== null &&
          Date.parse(String(row.activeUntil)) === Date.parse('2026-11-28T10:30:00.000Z'),
      ),
    ).toBe(true)
    const onSale = await readOnSaleCatalog(db, new Date('2026-11-28T11:00:00.000Z'), 'RUB')
    expect(onSale?.version).toBe('2026-12')
    const earlier = await readOnSaleCatalog(db, new Date('2026-11-25T00:00:00.000Z'), 'RUB')
    expect(earlier?.version).toBe('2026-11')
  })

  it('an existing subscriber keeps the price and terms paid for; new checkouts and renewals get the new list', async () => {
    const before = new Date('2026-11-20T10:00:00.000Z')
    const old = await buyAndPay({
      workspaceId: 'ws_old',
      planCode: 'BUSINESS',
      at: before,
      key: 'old',
    })
    expect(old.checkout.amountMinor).toBe(699_000)

    await activateRepricedCatalog(db, START_LIST)
    const during = new Date('2026-12-10T10:00:00.000Z')

    // Same row, same price, same 2026-10 terms until the paid period ends.
    const [item] = await db
      .select({ priceId: subscriptionItems.planPriceId })
      .from(subscriptionItems)
      .where(eq(subscriptionItems.type, 'BASE_PLAN'))
    expect(item!.priceId).toBe(old.checkout.planPriceId)
    const meter = new DrizzleAiRequestMeter(db as unknown as AeraDatabase)
    expect((await meter.getUsage('ws_old', during)).limit).toBe(1_500)
    expect(await workspaceLimits('ws_old')).toEqual({ maxUsers: 5, sources: 3 })

    // A new workspace buys on the new list and gets its seats, sources and AI requests.
    const fresh = await buyAndPay({
      workspaceId: 'ws_new',
      planCode: 'BUSINESS',
      at: during,
      key: 'new',
      aiRequestPackQuantity: 1,
    })
    expect(fresh.checkout.amountMinor).toBe(499_000 + 99_000)
    expect(fresh.checkout.planPriceId).toBe('price_business_month_rub_v2026_12_2026_12_01')
    expect((await meter.getUsage('ws_new', during)).limit).toBe(2_000 + 500)
    expect((await meter.creditRules('ws_new', during)).version).toBe('2026-12')
    // The paid 2026-10 period keeps the 2026-10 charging rules too.
    expect((await meter.creditRules('ws_old', during)).version).toBe('2026-10')
    // No seats on 2026-12: the workspace keeps its own user limit.
    expect(await workspaceLimits('ws_new')).toEqual({ maxUsers: 5, sources: 5 })

    // The next period is a new checkout, so it is priced from the list on sale then.
    await db
      .update(subscriptions)
      .set({ status: 'EXPIRED' })
      .where(eq(subscriptions.workspaceId, 'ws_old'))
    const renewal = await store.createOrReuseCheckout({
      workspaceId: 'ws_old',
      planCode: 'BUSINESS',
      integrationSlotQuantity: 0,
      idempotencyKey: 'old-renewal',
      at: new Date('2026-12-21T10:00:00.000Z'),
    })
    expect(renewal.checkout.amountMinor).toBe(499_000)
  })

  it('refuses add-ons that would let a plan reach the next one', async () => {
    await activateRepricedCatalog(db, START_LIST)
    const at = new Date('2026-12-02T10:00:00.000Z')
    const buy = (planCode: 'START' | 'BUSINESS', packs: number, unit: number, crm = 0) =>
      store.createOrReuseCheckout({
        workspaceId: 'ws_new',
        planCode,
        integrationSlotQuantity: crm,
        aiRequestPackQuantity: packs,
        aiPackUnit: unit,
        idempotencyKey: `cap-${planCode}-${packs}-${unit}-${crm}`,
        at,
      })
    await expect(buy('START', 3, 500)).rejects.toThrow('exceed')
    await expect(buy('START', 1, 2_000)).rejects.toThrow('exceed')
    await expect(buy('BUSINESS', 1, 5_000)).rejects.toThrow('exceed')
    await expect(buy('BUSINESS', 2, 2_000)).rejects.toThrow('exceed')
    await expect(buy('BUSINESS', 0, 500, 10)).rejects.toThrow('exceed')
    const ok = await buy('START', 2, 500, 2)
    expect(ok.checkout.amountMinor).toBe(149_000 + 2 * 99_000 + 2 * 34_900)
  })
})
