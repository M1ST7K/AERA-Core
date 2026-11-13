import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import * as schema from './schema'
import { DrizzleMoyskladReadStore, MoyskladReadCipher } from './moysklad-read-store'

const at = '2026-11-06T11:00:00.000Z'
const until = '2026-11-13T11:00:00.000Z'

describe('MoySklad fair encrypted-archive scheduling (0077)', () => {
  it('schedules stock-report backfill after owner consent without claiming completion', async () => {
    const pg = await createPgliteDb()
    try {
      const store = new DrizzleMoyskladReadStore(
        pg.db,
        new MoyskladReadCipher(Buffer.alloc(32, 42).toString('base64')),
      )
      await pg.db.insert(schema.workspaces).values({
        id: 'stock_w',
        name: 'Fixture',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await pg.db.insert(schema.connections).values({
        id: 'stock_c',
        workspaceId: 'stock_w',
        kind: 'business',
        position: 0,
        providerKey: 'rest-api',
        providerVersion: '1.0.0',
        displayName: 'Fixture',
        accountDescriptor: 'fixture',
        category: 'accounting',
        capabilities: {},
        status: 'healthy',
        config: { template: 'moysklad' },
      })
      await store.grant({
        workspaceId: 'stock_w',
        connectionId: 'stock_c',
        approvedBy: 'owner',
        approvedAt: at,
        expiresAt: until,
        collections: ['stock'],
      })
      expect((await store.pendingPageWindow(at, 4)).pages).toMatchObject([
        {
          workspaceId: 'stock_w',
          connectionId: 'stock_c',
          collection: 'stock',
          nextOffset: 0,
        },
      ])
      expect(await store.listPendingPages(at, 4)).toMatchObject([
        {
          collection: 'stock',
          nextOffset: 0,
        },
      ])
      expect(
        await store.coverage({
          workspaceId: 'stock_w',
          connectionId: 'stock_c',
          collection: 'stock',
        }),
      ).toMatchObject({
        state: 'not_started',
        storedCount: 0,
        complete: false,
      })
    } finally {
      await pg.close()
    }
  })

  it('does not starve consented positions behind more than 16 obsolete scope checkpoints', async () => {
    const pg = await createPgliteDb()
    try {
      const store = new DrizzleMoyskladReadStore(
        pg.db,
        new MoyskladReadCipher(Buffer.alloc(32, 43).toString('base64')),
      )
      await pg.db.insert(schema.workspaces).values({
        id: 'stale_w',
        name: 'Fixture',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await pg.db.insert(schema.connections).values({
        id: 'stale_c',
        workspaceId: 'stale_w',
        kind: 'business',
        position: 0,
        providerKey: 'rest-api',
        providerVersion: '1.0.0',
        displayName: 'Fixture',
        accountDescriptor: 'fixture',
        category: 'accounting',
        capabilities: {},
        status: 'healthy',
        config: { template: 'moysklad' },
      })
      const scope = { workspaceId: 'stale_w', connectionId: 'stale_c' }
      await store.grant({
        ...scope,
        approvedBy: 'owner',
        approvedAt: at,
        expiresAt: until,
        collections: ['purchaseorder'],
      })
      const doc = 'b18b7b90-4493-4e53-a721-c0e44b0b9e05'
      expect(
        await store.commitPage({
          ...scope,
          collection: 'purchaseorder',
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [{ id: doc, value: { id: doc } }],
        }),
      ).toBe(true)
      // Simulate historical orphaned progress after a scope or migration bug.
      // These checkpoints must not obscure the currently approved category.
      await pg.db.insert(schema.moyskladReadProgress).values(
        Array.from({ length: 17 }, (_, i) => ({
          ...scope,
          collection:
            'positions:customerorder:00000000-0000-4000-8000-' + String(i).padStart(12, '0'),
          nextOffset: 0,
          fetchedCount: 0,
          reportedTotal: null,
          state: 'not_started' as const,
          checkedAt: at,
        })),
      )
      expect((await store.pendingPageWindow(at, 4)).pages).toMatchObject([
        {
          ...scope,
          collection: 'positions:purchaseorder:' + doc,
          nextOffset: 0,
        },
      ])
    } finally {
      await pg.close()
    }
  })

  it('drains consented document positions even while a second primary collection is blocked', async () => {
    const pg = await createPgliteDb()
    try {
      const store = new DrizzleMoyskladReadStore(
        pg.db,
        new MoyskladReadCipher(Buffer.alloc(32, 44).toString('base64')),
      )
      const scope = { workspaceId: 'blocked_w', connectionId: 'blocked_c' }
      await pg.db.insert(schema.workspaces).values({
        id: scope.workspaceId,
        name: 'Fixture',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await pg.db.insert(schema.connections).values({
        id: scope.connectionId,
        workspaceId: scope.workspaceId,
        kind: 'business',
        position: 0,
        providerKey: 'rest-api',
        providerVersion: '1.0.0',
        displayName: 'Fixture',
        accountDescriptor: 'fixture',
        category: 'accounting',
        capabilities: {},
        config: { template: 'moysklad' },
        status: 'healthy',
      })
      await store.grant({
        ...scope,
        approvedBy: 'owner',
        approvedAt: at,
        expiresAt: until,
        collections: ['customerorder', 'stock'],
      })
      const documentId = 'b18b7b90-4493-4e53-a721-c0e44b0b9e05'
      expect(
        await store.commitPage({
          ...scope,
          collection: 'customerorder',
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [{ id: documentId, value: { id: documentId } }],
        }),
      ).toBe(true)
      const nested = 'positions:customerorder:' + documentId
      // The stock report remains pending and may keep returning 403, but must
      // not cause the already-discovered document's positions to be skipped.
      for (const rotation of [0, 1, 4, 9]) {
        const selection = await store.pendingPageWindow(at, 4, undefined, rotation)
        expect(selection.pages[0]).toMatchObject({
          ...scope,
          collection: nested,
          nextOffset: 0,
        })
        expect(selection.pages.some((page) => page.collection === 'stock')).toBe(true)
      }
      const itemId = '51c380cf-97ef-469f-b650-b441ea7c4186'
      expect(
        await store.commitPage({
          ...scope,
          collection: nested,
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [{ id: itemId, value: { id: itemId, quantity: 2 } }],
        }),
      ).toBe(true)
      expect((await store.pendingPageWindow(at, 4)).pages).toMatchObject([
        { ...scope, collection: 'stock', nextOffset: 0 },
      ])
      expect((await store.coverage({ ...scope, collection: nested })).complete).toBe(false)
    } finally {
      await pg.close()
    }
  })

  it('uses the four-page budget on a single consent without starving primary documents', async () => {
    const pg = await createPgliteDb()
    try {
      const store = new DrizzleMoyskladReadStore(
        pg.db,
        new MoyskladReadCipher(Buffer.alloc(32, 45).toString('base64')),
      )
      const scope = { workspaceId: 'bulk_w', connectionId: 'bulk_c' }
      await pg.db.insert(schema.workspaces).values({
        id: scope.workspaceId,
        name: 'Fixture',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await pg.db.insert(schema.connections).values({
        id: scope.connectionId,
        workspaceId: scope.workspaceId,
        kind: 'business',
        position: 0,
        providerKey: 'rest-api',
        providerVersion: '1.0.0',
        displayName: 'Fixture',
        accountDescriptor: 'fixture',
        category: 'accounting',
        capabilities: {},
        status: 'healthy',
        config: { template: 'moysklad' },
      })
      await store.grant({
        ...scope,
        approvedBy: 'owner',
        approvedAt: at,
        expiresAt: until,
        collections: ['customerorder', 'product', 'retaildemand', 'retailsalesreturn'],
      })
      const documents = Array.from(
        { length: 6 },
        (_, i) => 'b18b7b90-4493-4e53-a721-' + String(i + 1).padStart(12, '0'),
      )
      expect(
        await store.commitPage({
          ...scope,
          collection: 'customerorder',
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: documents.length,
          checkedAt: at,
          rows: documents.map((id) => ({ id, value: { id } })),
        }),
      ).toBe(true)
      const batch = await store.pendingPageWindow(at, 4)
      expect(batch.pages).toHaveLength(4)
      expect(batch.nextAfter).toBeNull()
      expect(new Set(batch.pages.map((page) => page.collection)).size).toBe(4)
      expect(
        batch.pages.filter((page) => page.collection.startsWith('positions:customerorder:')),
      ).toHaveLength(3)
      expect(batch.pages.some((page) => page.collection === 'product')).toBe(true)
      expect(
        batch.pages.every(
          (page) =>
            page.workspaceId === scope.workspaceId && page.connectionId === scope.connectionId,
        ),
      ).toBe(true)
    } finally {
      await pg.close()
    }
  })

  it('covers grants beyond the first 16 without duplicate or skipped workspace cursors', async () => {
    const pg = await createPgliteDb()
    const store = new DrizzleMoyskladReadStore(
      pg.db,
      new MoyskladReadCipher(Buffer.alloc(32, 41).toString('base64')),
    )
    try {
      for (let i = 0; i < 20; i++) {
        const workspaceId = 'ws_' + String(i).padStart(3, '0')
        const connectionId = 'conn_' + String(i).padStart(3, '0')
        await pg.db.insert(schema.workspaces).values({
          id: workspaceId,
          name: 'Fixture',
          baseCurrency: 'RUB',
          timezone: 'Europe/Moscow',
          locale: 'ru',
        })
        await pg.db.insert(schema.connections).values({
          id: connectionId,
          workspaceId,
          kind: 'business',
          position: 0,
          providerKey: 'rest-api',
          providerVersion: '1.0.0',
          displayName: 'Fixture',
          accountDescriptor: 'fixture',
          category: 'accounting',
          capabilities: {},
          status: 'healthy',
          config: { template: 'moysklad' },
        })
        await store.grant({
          workspaceId,
          connectionId,
          approvedBy: 'owner-fixture',
          approvedAt: at,
          expiresAt: until,
          collections: ['product', 'customerorder'],
        })
      }
      const observed: string[] = []
      let cursor: { workspaceId: string; connectionId: string } | undefined
      for (let turn = 0; turn < 8; turn++) {
        const batch = await store.pendingPageWindow(at, 4, cursor, turn)
        observed.push(...batch.pages.map((row) => row.workspaceId))
        if (!batch.nextAfter) break
        cursor = batch.nextAfter
      }
      expect(observed).toHaveLength(20)
      expect(new Set(observed).size).toBe(20)
      expect(observed[0]).toBe('ws_000')
      expect(observed.at(-1)).toBe('ws_019')
      const rotated = await store.pendingPageWindow(at, 1, undefined, 1)
      expect(rotated.pages[0]).toMatchObject({
        workspaceId: 'ws_000',
        collection: 'customerorder',
      })
      const expired = await store.pendingPageWindow(until, 4)
      expect(expired.pages).toEqual([])
      await expect(store.pendingPageWindow('invalid', 4)).rejects.toThrow()
    } finally {
      await pg.close()
    }
  })
})
