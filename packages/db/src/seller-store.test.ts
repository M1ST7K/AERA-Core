import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import * as s from './schema'
import {
  DrizzleSellerProfileStore,
  MemorySellerProfileStore,
  type SellerProfile,
  type SellerProfileStore,
} from './seller-store'

const profile: SellerProfile = {
  legalName: 'ООО «Ромашка»',
  taxId: '7707083893',
  kpp: '770701001',
  ogrn: '1027700132195',
  address: 'Москва, ул. Ленина, 1',
  bankName: 'АО «ТБанк»',
  bik: '044525974',
  account: '40702810000000000001',
  correspondentAccount: '30101810145250000974',
  signer: 'Иванов И. И.',
  vatNote: 'Без НДС',
  updatedAt: '2026-11-11T10:00:00.000Z',
}

async function contract(store: SellerProfileStore) {
  expect(await store.get('ws_seller')).toBeNull()
  await store.put('ws_seller', profile)
  expect(await store.get('ws_seller')).toEqual(profile)
  await store.put('ws_seller', { ...profile, kpp: null })
  expect((await store.get('ws_seller'))?.kpp).toBeNull()
}

describe('seller profile store', () => {
  it('memory', async () => {
    await contract(new MemorySellerProfileStore())
  })
  it('postgres', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.insert(s.workspaces).values({
        id: 'ws_seller',
        name: 'Seller',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await contract(new DrizzleSellerProfileStore(pg.db as never))
    } finally {
      await pg.close()
    }
  })
})
