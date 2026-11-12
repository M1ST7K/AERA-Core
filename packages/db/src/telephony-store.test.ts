import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import * as s from './schema'
import {
  DrizzleTelephonyExtensionStore,
  MemoryTelephonyExtensionStore,
  type TelephonyExtensionStore,
} from './telephony-store'

const at = '2026-11-11T10:00:00.000Z'

async function contract(store: TelephonyExtensionStore) {
  await store.set('ws_tel', 'user_1', '101', at)
  await store.set('ws_tel', 'user_2', '102', at)
  await store.set('ws_tel', 'user_1', '105', at)
  const rows = (await store.list('ws_tel')).sort((a, b) => a.userId.localeCompare(b.userId))
  expect(rows.map((row) => [row.userId, row.extension])).toEqual([
    ['user_1', '105'],
    ['user_2', '102'],
  ])
  expect(rows[0]?.updatedAt).toBe(at)
  await store.set('ws_tel', 'user_2', null, at)
  expect((await store.list('ws_tel')).length).toBe(1)
  expect(await store.list('ws_other')).toEqual([])
}

describe('telephony extension store', () => {
  it('memory', async () => {
    await contract(new MemoryTelephonyExtensionStore())
  })
  it('postgres', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.insert(s.workspaces).values({
        id: 'ws_tel',
        name: 'Tel',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await contract(new DrizzleTelephonyExtensionStore(pg.db as never))
    } finally {
      await pg.close()
    }
  })
})
