import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import * as s from './schema'
import { DrizzleMoyskladReadStore, MoyskladReadCipher } from './moysklad-read-store'

const identity = { workspaceId: 'ws_a', connectionId: 'conn_a' }
const t0 = Date.parse('2026-11-06T10:00:00.000Z')
const iso = (ms: number) => new Date(t0 + ms).toISOString()
const DAY = 24 * 60 * 60_000

async function initialized() {
  const pg = await createPgliteDb()
  await pg.db.insert(s.workspaces).values({
    id: 'ws_a',
    name: 'Test',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru',
  })
  await pg.db.insert(s.connections).values({
    id: 'conn_a',
    workspaceId: 'ws_a',
    kind: 'business',
    position: 0,
    providerKey: 'rest-api',
    providerVersion: '1',
    displayName: 'Test MoySklad',
    accountDescriptor: 'test',
    category: 'accounting',
    capabilities: {},
    status: 'healthy',
    config: { template: 'moysklad' },
  })
  const store = new DrizzleMoyskladReadStore(
    pg.db as never,
    new MoyskladReadCipher(Buffer.alloc(32, 7).toString('base64')),
  )
  await store.grant({
    ...identity,
    approvedBy: 'owner_1',
    approvedAt: iso(0),
    expiresAt: iso(30 * DAY),
    collections: ['product'],
  })
  return { pg, store }
}

/** Reads `ids` page by page as the worker would, with a provider total per page. */
async function pass(
  store: DrizzleMoyskladReadStore,
  ids: string[],
  at: number,
  total: (page: number) => number = () => ids.length,
) {
  for (let offset = 0, page = 0; offset < ids.length; offset += 100, page += 1) {
    const rows = ids.slice(offset, offset + 100).map((id) => ({ id, value: { id, v: at } }))
    const next = offset + rows.length < ids.length ? offset + rows.length : null
    const ok = await store.commitPage({
      ...identity,
      collection: 'product',
      expectedOffset: offset,
      nextOffset: next,
      reportedTotal: total(page),
      checkedAt: iso(at),
      rows,
    })
    if (!ok) return false
  }
  return true
}

const ids = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => `p-${String(from + i).padStart(6, '0')}`)

describe(
  'MoySklad read store passes: >10k history, changes, deletions (Core #368)',
  { timeout: 120_000 },
  () => {
    it('reads more than 10 000 rows in one pass with no silent cap and resumes at a page boundary', async () => {
      const { pg, store } = await initialized()
      try {
        const all = ids(10_250)
        // Pages 0..37 land, then the worker crashes. A replayed or skipped page is refused.
        for (let offset = 0; offset < 3_800; offset += 100) {
          const rows = all.slice(offset, offset + 100).map((id) => ({ id, value: { id } }))
          expect(
            await store.commitPage({
              ...identity,
              collection: 'product',
              expectedOffset: offset,
              nextOffset: offset + 100,
              reportedTotal: all.length,
              checkedAt: iso(1),
              rows,
            }),
          ).toBe(true)
        }
        const half = await store.coverage({ ...identity, collection: 'product' })
        expect(half).toMatchObject({ state: 'partial', fetchedCount: 3_800, nextOffset: 3_800 })
        const replay = all.slice(3_700, 3_800).map((id) => ({ id, value: { id } }))
        expect(
          await store.commitPage({
            ...identity,
            collection: 'product',
            expectedOffset: 3_700,
            nextOffset: 3_800,
            reportedTotal: all.length,
            checkedAt: iso(1),
            rows: replay,
          }),
        ).toBe(false)
        const skipped = all.slice(3_900, 4_000).map((id) => ({ id, value: { id } }))
        expect(
          await store.commitPage({
            ...identity,
            collection: 'product',
            expectedOffset: 3_900,
            nextOffset: 4_000,
            reportedTotal: all.length,
            checkedAt: iso(1),
            rows: skipped,
          }),
        ).toBe(false)
        for (let offset = 3_800; offset < all.length; offset += 100) {
          const rows = all.slice(offset, offset + 100).map((id) => ({ id, value: { id } }))
          const next = offset + 100 < all.length ? offset + 100 : null
          expect(
            await store.commitPage({
              ...identity,
              collection: 'product',
              expectedOffset: offset,
              nextOffset: next,
              reportedTotal: all.length,
              checkedAt: iso(2),
              rows,
            }),
          ).toBe(true)
        }
        expect(await store.coverage({ ...identity, collection: 'product' })).toMatchObject({
          state: 'page_exhausted_unverified',
          storedCount: 10_250,
          fetchedCount: 10_250,
          reportedTotal: 10_250,
          lastCompletedCount: 10_250,
          deletedCount: 0,
          complete: false,
        })
      } finally {
        await pg.close()
      }
    })

    it('a later stable pass tombstones deleted rows, keeps changed ones and restores a row that returns', async () => {
      const { pg, store } = await initialized()
      try {
        const first = ids(250)
        expect(await pass(store, first, 0)).toBe(true)
        // Nothing is re-read before the interval, and only consented sources are touched.
        expect(await store.startRescans(iso(DAY - 1), DAY)).toBe(0)
        expect(await store.startRescans(iso(DAY + 1), DAY)).toBe(1)
        expect(await store.startRescans(iso(DAY + 1), DAY)).toBe(0)

        const second = first.filter((id) => !['p-000003', 'p-000120', 'p-000249'].includes(id))
        expect(await pass(store, second, DAY + 2)).toBe(true)
        expect(await store.coverage({ ...identity, collection: 'product' })).toMatchObject({
          pass: 2,
          storedCount: 247,
          deletedCount: 3,
          lastTombstoned: 3,
          complete: false,
        })

        expect(await store.startRescans(iso(2 * DAY + 3), DAY)).toBe(1)
        expect(await pass(store, [...second, 'p-000120'].sort(), 2 * DAY + 4)).toBe(true)
        expect(await store.coverage({ ...identity, collection: 'product' })).toMatchObject({
          pass: 3,
          storedCount: 248,
          deletedCount: 2,
          lastTombstoned: 0,
        })
      } finally {
        await pg.close()
      }
    })

    it('a pass during which the provider total moved deletes nothing and is retried later', async () => {
      const { pg, store } = await initialized()
      try {
        expect(await pass(store, ids(300), 0)).toBe(true)
        await store.startRescans(iso(DAY + 1), DAY)
        // Rows were deleted mid-pass, so offset paging may have skipped live rows.
        const moving = ids(200)
        expect(await pass(store, moving, DAY + 2, (page) => (page === 0 ? 300 : 200))).toBe(true)
        const stuck = await store.coverage({ ...identity, collection: 'product' })
        expect(stuck).toMatchObject({
          state: 'provider_total_changed',
          deletedCount: 0,
          storedCount: 300,
        })
        expect(await store.startRescans(iso(2 * DAY + 3), DAY)).toBe(1)
        expect(await pass(store, moving, 2 * DAY + 4)).toBe(true)
        expect(await store.coverage({ ...identity, collection: 'product' })).toMatchObject({
          pass: 3,
          storedCount: 200,
          deletedCount: 100,
          lastTombstoned: 100,
        })
      } finally {
        await pg.close()
      }
    })

    it('revoking consent stops re-scans and still purges everything, tombstones included', async () => {
      const { pg, store } = await initialized()
      try {
        expect(await pass(store, ids(120), 0)).toBe(true)
        await store.revoke({ ...identity, at: iso(1) })
        expect(await store.startRescans(iso(DAY + 1), DAY)).toBe(0)
        expect(await pg.db.select().from(s.moyskladReadObjects)).toHaveLength(0)
      } finally {
        await pg.close()
      }
    })
  },
)
