import { and, eq, isNull } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { activateAera2Catalog } from './billing-catalog-activation'
import { aiRequestPackPrices, planPrices } from './billing-schema'
import { createPgliteDb } from './index'

let db: Awaited<ReturnType<typeof createPgliteDb>>['db']
let close: () => Promise<void>

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
})
afterEach(async () => {
  await close()
})

describe('AERA 2.0 price list activation', () => {
  it('a deploy alone sells nothing new: every price row is on the 2026-10 list', async () => {
    const rows = await db.select({ v: planPrices.catalogVersion }).from(planPrices)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((row) => row.v === '2026-10')).toBe(true)
  })

  it('adds the new RUB list, closes the old RUB rows at that moment, keeps USD, and is repeatable', async () => {
    const before = await db.select().from(planPrices)
    const result = await activateAera2Catalog(db, '2026-12-01T00:00:00.000Z')
    expect(result).toMatchObject({ planPricesAdded: 6, aiPackPricesAdded: 3 })

    const open = await db
      .select()
      .from(planPrices)
      .where(and(eq(planPrices.currency, 'RUB'), isNull(planPrices.activeUntil)))
    expect(open.every((row) => row.catalogVersion === '2026-11')).toBe(true)
    expect(open.map((row) => row.amountMinor).sort((a, b) => a - b)).toEqual([
      149_000, 499_000, 1_199_000, 1_430_400, 4_790_400, 11_510_400,
    ])
    // Old rows are only closed, never changed or removed: subscriptions keep pointing at them.
    const after = await db.select().from(planPrices)
    for (const row of before) {
      const same = after.find((next) => next.id === row.id)!
      expect(same.amountMinor).toBe(row.amountMinor)
      if (row.currency === 'USD') expect(same.activeUntil).toBe(row.activeUntil)
    }
    const packs = await db
      .select({ unit: aiRequestPackPrices.unitRequests })
      .from(aiRequestPackPrices)
      .where(eq(aiRequestPackPrices.catalogVersion, '2026-11'))
    expect(packs.map((row) => row.unit).sort((a, b) => a - b)).toEqual([500, 2_000, 5_000])

    const again = await activateAera2Catalog(db, '2026-12-01T00:00:00.000Z')
    expect(again).toMatchObject({ planPricesAdded: 0, aiPackPricesAdded: 0, legacyRowsClosed: 0 })
  })
})
