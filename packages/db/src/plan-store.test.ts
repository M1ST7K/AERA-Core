import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import {
  DrizzleSalesPlanStore,
  MemorySalesPlanStore,
  TEAM_PLAN_OWNER,
  type SalesPlanStore,
} from './plan-store'
import * as s from './schema'

const at = '2026-11-11T10:00:00.000Z'

async function contract(store: SalesPlanStore) {
  expect(await store.list('ws_plan', '2026-11')).toEqual([])
  await store.put('ws_plan', {
    period: '2026-11',
    ownerKey: 'usr_a',
    metric: 'won_amount',
    target: 50_000_000,
    updatedAt: at,
    updatedBy: 'usr_owner',
  })
  await store.put('ws_plan', {
    period: '2026-11',
    ownerKey: TEAM_PLAN_OWNER,
    metric: 'won_count',
    target: 40,
    updatedAt: at,
    updatedBy: null,
  })
  await store.put('ws_plan', {
    period: '2026-12',
    ownerKey: 'usr_a',
    metric: 'won_amount',
    target: 1,
    updatedAt: at,
    updatedBy: null,
  })
  // Same key replaces the target.
  await store.put('ws_plan', {
    period: '2026-11',
    ownerKey: 'usr_a',
    metric: 'won_amount',
    target: 60_000_000,
    updatedAt: at,
    updatedBy: 'usr_owner',
  })
  const november = await store.list('ws_plan', '2026-11')
  expect(november).toHaveLength(2)
  expect(november.find((row) => row.ownerKey === 'usr_a')?.target).toBe(60_000_000)
  await store.remove('ws_plan', '2026-11', 'usr_a', 'won_amount')
  expect((await store.list('ws_plan', '2026-11')).map((row) => row.ownerKey)).toEqual([
    TEAM_PLAN_OWNER,
  ])
  expect(await store.list('ws_other', '2026-11')).toEqual([])
}

describe('sales plan store', () => {
  it('memory', async () => {
    await contract(new MemorySalesPlanStore())
  })
  it('postgres', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.insert(s.workspaces).values({
        id: 'ws_plan',
        name: 'Plan',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await contract(new DrizzleSalesPlanStore(pg.db as never))
    } finally {
      await pg.close()
    }
  })
})
