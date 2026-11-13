import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import * as s from './schema'
import {
  DrizzleMoyskladReadStore,
  MoyskladReadCipher,
  moyskladArchiveConsentCollection,
  moyskladArchivePositionsKey,
} from './moysklad-read-store'

const at = '2026-11-06T10:00:00.000Z'
const identity = { workspaceId: 'ws_a', connectionId: 'conn_a' }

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
  const cipher = new MoyskladReadCipher(Buffer.alloc(32, 42).toString('base64'))
  return { pg, store: new DrizzleMoyskladReadStore(pg.db as never, cipher), cipher }
}

describe('MoySklad owner grant summary for ASK', () => {
  it('shows only current, scoped archive consent and hides expired/revoked grants', async () => {
    const { pg, store } = await initialized()
    try {
      expect(await store.grantSummary({ ...identity, at })).toBeNull()
      await store.grant({
        ...identity,
        approvedBy: 'owner_1',
        approvedAt: at,
        expiresAt: '2026-11-25T10:00:00.000Z',
        collections: ['product', 'customerorder'],
      })
      const current = await store.grantSummary({
        ...identity,
        at: '2026-11-07T10:00:00.000Z',
      })
      expect(current).toMatchObject({
        collections: ['customerorder', 'product'],
        approvedAt: at,
      })
      expect(JSON.stringify(current)).not.toContain('owner_1')
      expect(
        await store.grantSummary({
          ...identity,
          at: '2026-12-01T10:00:00.000Z',
        }),
      ).toBeNull()
      await store.revoke({ ...identity, at: '2026-11-08T10:00:00.000Z' })
      expect(
        await store.grantSummary({
          ...identity,
          at: '2026-11-09T10:00:00.000Z',
        }),
      ).toBeNull()
    } finally {
      await pg.close()
    }
  })
})

describe('MoySklad full-fidelity encrypted store foundation (0077)', () => {
  it('persists pages + cursor atomically only after scoped consent; keeps plaintext out of DB', async () => {
    const { pg, store, cipher } = await initialized()
    try {
      const first = {
        ...identity,
        collection: 'product',
        expectedOffset: 0,
        nextOffset: 1,
        reportedTotal: 2,
        checkedAt: at,
        rows: [{ id: 'product-1', value: { id: 'product-1', name: 'Secret customer purchase' } }],
      }
      expect(await store.commitPage(first)).toBe(false)
      await pg.db.insert(s.workspaces).values({
        id: 'ws_b',
        name: 'Other',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await expect(
        store.grant({
          ...identity,
          workspaceId: 'ws_b',
          approvedBy: 'owner_b',
          approvedAt: at,
          expiresAt: '2026-12-01T10:00:00.000Z',
          collections: ['product'],
        }),
      ).rejects.toThrow('MoySklad connection mismatch')
      await store.grant({
        ...identity,
        approvedBy: 'owner_1',
        approvedAt: at,
        expiresAt: '2026-12-01T10:00:00.000Z',
        collections: ['product', 'customerorder'],
      })
      expect(
        await store.commitPage({
          ...first,
          committedAt: '2026-12-01T10:00:00.000Z',
        }),
      ).toBe(false)
      await expect(
        store.commitPage({
          ...first,
          committedAt: '2026-11-06T09:59:59.000Z',
        }),
      ).rejects.toThrow('Invalid MoySklad provider page')
      expect(await store.commitPage(first)).toBe(true)
      expect(await store.commitPage(first)).toBe(false)
      const [encrypted] = await pg.db.select().from(s.moyskladReadObjects)
      expect(encrypted?.ciphertext).not.toContain('Secret customer purchase')
      expect(encrypted).toBeDefined()
      if (!encrypted) throw new Error('encrypted record missing')
      expect(
        cipher.open({ ...identity, collection: 'product', providerId: 'product-1' }, encrypted),
      ).toMatchObject({ name: 'Secret customer purchase' })
      expect(() =>
        cipher.open(
          { ...identity, collection: 'customerorder', providerId: 'product-1' },
          encrypted,
        ),
      ).toThrow()
      expect(
        await store.commitPage({
          ...first,
          expectedOffset: 1,
          nextOffset: null,
          rows: [{ id: 'product-2', value: { id: 'product-2', name: 'Other' } }],
        }),
      ).toBe(true)
      expect(await store.coverage({ ...identity, collection: 'product' })).toMatchObject({
        state: 'page_exhausted_unverified',
        storedCount: 2,
        fetchedCount: 2,
        reportedTotal: 2,
        complete: false,
        coveragePercent: null,
      })
    } finally {
      await pg.close()
    }
  })

  it('atomically queues nested document positions and schedules them after consented parent pages', async () => {
    const { pg, store } = await initialized()
    const documentId = 'b18b7b90-4493-4e53-a721-c0e44b0b9e05'
    const positionId = '51c380cf-97ef-469f-b650-b441ea7c4186'
    try {
      await store.grant({
        ...identity,
        approvedBy: 'owner_1',
        approvedAt: at,
        expiresAt: '2026-12-01T10:00:00.000Z',
        collections: ['customerorder'],
      })
      expect(
        await store.commitPage({
          ...identity,
          collection: 'customerorder',
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [{ id: documentId, value: { id: documentId, name: 'Private order' } }],
        }),
      ).toBe(true)
      const nestedKey = 'positions:customerorder:' + documentId
      const pending = await store.pendingPageWindow(at, 4)
      expect(pending.pages).toMatchObject([
        {
          ...identity,
          collection: nestedKey,
          nextOffset: 0,
        },
      ])
      expect(await store.isAuthorized({ ...identity, collection: nestedKey, at })).toBe(true)
      expect(
        await store.commitPage({
          ...identity,
          collection: nestedKey,
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [{ id: positionId, value: { id: positionId, quantity: 4, price: 1200 } }],
        }),
      ).toBe(true)
      expect((await store.coverage({ ...identity, collection: nestedKey })).storedCount).toBe(1)
      expect((await store.pendingPageWindow(at, 4)).pages).toEqual([])
      await store.revoke({ ...identity, at: '2026-11-06T11:00:00.000Z' })
      expect((await store.coverage({ ...identity, collection: nestedKey })).storedCount).toBe(0)
    } finally {
      await pg.close()
    }
  })

  it('rejects unauthorized collections, changed source totals and revoked permission', async () => {
    const { pg, store } = await initialized()
    try {
      await store.grant({
        ...identity,
        approvedBy: 'owner_1',
        approvedAt: at,
        expiresAt: '2026-12-01T10:00:00.000Z',
        collections: ['product'],
      })
      const page = {
        ...identity,
        collection: 'product',
        expectedOffset: 0,
        nextOffset: 1,
        reportedTotal: 10,
        checkedAt: at,
        rows: [{ id: 'x', value: { id: 'x', name: 'X' } }],
      }
      expect(await store.commitPage({ ...page, collection: 'counterparty' })).toBe(false)
      expect(await store.commitPage(page)).toBe(true)
      expect(
        await store.commitPage({
          ...page,
          expectedOffset: 1,
          nextOffset: 2,
          reportedTotal: 12,
          rows: [{ id: 'y', value: { id: 'y', name: 'Y' } }],
        }),
      ).toBe(true)
      expect((await store.coverage({ ...identity, collection: 'product' })).state).toBe(
        'provider_total_changed',
      )
      await store.revoke({ ...identity, at: '2026-11-06T11:00:00.000Z' })
      expect((await store.coverage({ ...identity, collection: 'product' })).storedCount).toBe(0)
      expect(await store.commitPage(page)).toBe(false)
    } finally {
      await pg.close()
    }
  })

  it('refuses a stale auto-sync page after the owner reconsents to the same collection', async () => {
    const { pg, store } = await initialized()
    try {
      await store.grant({
        ...identity,
        approvedBy: 'owner_1',
        approvedAt: at,
        expiresAt: '2026-11-07T10:00:00.000Z',
        collections: ['product'],
      })
      const jobs = await store.listPendingPages(at, 4)
      expect(jobs).toHaveLength(1)
      await store.grant({
        ...identity,
        approvedBy: 'owner_1',
        approvedAt: '2026-11-06T10:00:01.000Z',
        expiresAt: '2026-11-07T10:00:01.000Z',
        collections: ['product'],
      })
      expect(
        await store.commitPage({
          ...identity,
          collection: 'product',
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          committedAt: '2026-11-06T10:00:02.000Z',
          consentApprovedAt: jobs[0]!.approvedAt,
          rows: [{ id: 'p1', value: { id: 'p1', name: 'Old grant snapshot' } }],
        }),
      ).toBe(false)
      expect((await store.coverage({ ...identity, collection: 'product' })).storedCount).toBe(0)
    } finally {
      await pg.close()
    }
  })

  it('lists only active scoped unfinished pages for the automatic read-only worker', async () => {
    const { pg, store } = await initialized()
    try {
      expect(await store.listPendingPages(at, 4)).toEqual([])
      await store.grant({
        ...identity,
        approvedBy: 'owner_1',
        approvedAt: at,
        expiresAt: '2026-11-07T10:00:00.000Z',
        collections: ['product', 'customerorder'],
      })
      expect(await store.listPendingPages(at, 4)).toMatchObject([
        { ...identity, collection: 'product', nextOffset: 0, approvedAt: at },
        { ...identity, collection: 'customerorder', nextOffset: 0, approvedAt: at },
      ])
      expect(
        await store.commitPage({
          ...identity,
          collection: 'product',
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [{ id: 'p1', value: { id: 'p1', name: 'Private' } }],
        }),
      ).toBe(true)
      expect(await store.listPendingPages(at, 4)).toEqual([
        { ...identity, collection: 'customerorder', nextOffset: 0, approvedAt: at },
      ])
      expect(await store.listPendingPages('2026-11-07T10:00:00.000Z', 4)).toEqual([])
      await expect(store.listPendingPages('bad-time', 4)).rejects.toThrow()
    } finally {
      await pg.close()
    }
  })

  it('purges old raw snapshots immediately upon new, narrower consent and denies expired reads', async () => {
    const { pg, store } = await initialized()
    try {
      await store.grant({
        ...identity,
        approvedBy: 'owner',
        approvedAt: at,
        expiresAt: '2026-11-07T10:00:00.000Z',
        collections: ['product', 'counterparty'],
      })
      expect(await store.isAuthorized({ ...identity, collection: 'product', at })).toBe(true)
      expect(
        await store.commitPage({
          ...identity,
          collection: 'product',
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [{ id: 'p1', value: { id: 'p1', name: 'Sensitive retained?' } }],
        }),
      ).toBe(true)
      expect((await store.coverage({ ...identity, collection: 'product' })).storedCount).toBe(1)
      await store.grant({
        ...identity,
        approvedBy: 'owner',
        approvedAt: '2026-11-06T11:00:00.000Z',
        expiresAt: '2026-11-07T11:00:00.000Z',
        collections: ['counterparty'],
      })
      expect(
        await store.isAuthorized({
          ...identity,
          collection: 'product',
          at: '2026-11-06T11:01:00.000Z',
        }),
      ).toBe(false)
      expect((await store.coverage({ ...identity, collection: 'product' })).storedCount).toBe(0)
      expect(
        await store.isAuthorized({
          ...identity,
          collection: 'counterparty',
          at: '2026-11-07T11:00:00.000Z',
        }),
      ).toBe(false)
      expect(await store.purgeExpired('2026-11-07T11:00:00.000Z')).toBe(1)
      expect(
        await store.isAuthorized({
          ...identity,
          collection: 'counterparty',
          at: '2026-11-07T11:00:01.000Z',
        }),
      ).toBe(false)
    } finally {
      await pg.close()
    }
  })
  it('position page identity inherits parent document consent but cannot impersonate another collection', async () => {
    const { pg, store } = await initialized()
    try {
      await store.grant({
        ...identity,
        approvedBy: 'owner_1',
        approvedAt: at,
        expiresAt: '2026-12-01T10:00:00.000Z',
        collections: ['customerorder'],
      })
      const document = '12345678-1234-1234-1234-123456789abc'
      const positions = moyskladArchivePositionsKey('customerorder', document)
      expect(positions).toBe(`positions:customerorder:${document}`)
      expect(moyskladArchivePositionsKey('customerorder', '../../unsafe')).toBeNull()
      expect(moyskladArchiveConsentCollection('positions:customerorder:not-uuid')).toBeNull()
      expect(await store.isAuthorized({ ...identity, collection: positions!, at })).toBe(true)
      expect(
        await store.isAuthorized({
          ...identity,
          collection: `positions:purchaseorder:${document}`,
          at,
        }),
      ).toBe(false)
      const record = { id: 'pos-1', quantity: 3, assortment: { meta: { type: 'product' } } }
      expect(
        await store.commitPage({
          ...identity,
          collection: positions!,
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [{ id: 'pos-1', value: record }],
        }),
      ).toBe(true)
      expect((await store.coverage({ ...identity, collection: positions! })).storedCount).toBe(1)
      expect(
        await store.commitPage({
          ...identity,
          collection: 'positions:purchaseorder:' + document,
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 0,
          checkedAt: at,
          rows: [],
        }),
      ).toBe(false)
      await store.revoke({ ...identity, at: '2026-11-06T11:00:00.000Z' })
      expect((await store.coverage({ ...identity, collection: positions! })).storedCount).toBe(0)
    } finally {
      await pg.close()
    }
  })

  it('expiry cleanup is one-time and preserves renewed owner consent', async () => {
    const { pg, store } = await initialized()
    try {
      const start = '2026-11-06T10:00:00.000Z'
      const firstExpiry = '2026-11-07T10:00:00.000Z'
      await store.grant({
        ...identity,
        approvedBy: 'owner_a',
        approvedAt: start,
        expiresAt: firstExpiry,
        collections: ['product'],
      })
      expect(
        await store.commitPage({
          ...identity,
          collection: 'product',
          expectedOffset: 0,
          nextOffset: null,
          checkedAt: start,
          reportedTotal: 1,
          rows: [{ id: 'old', value: { id: 'old', secret: 'sensitive' } }],
        }),
      ).toBe(true)
      expect(await store.purgeExpired(firstExpiry)).toBe(1)
      expect(await store.purgeExpired(firstExpiry)).toBe(0)
      expect((await store.coverage({ ...identity, collection: 'product' })).storedCount).toBe(0)

      await store.grant({
        ...identity,
        approvedBy: 'owner_a',
        approvedAt: '2026-11-07T10:01:00.000Z',
        expiresAt: '2026-11-20T10:00:00.000Z',
        collections: ['product'],
      })
      expect(
        await store.commitPage({
          ...identity,
          collection: 'product',
          expectedOffset: 0,
          nextOffset: null,
          checkedAt: '2026-11-07T10:02:00.000Z',
          reportedTotal: 1,
          rows: [{ id: 'new', value: { id: 'new' } }],
        }),
      ).toBe(true)
      expect(await store.purgeExpired('2026-11-07T10:10:00.000Z')).toBe(0)
      expect((await store.coverage({ ...identity, collection: 'product' })).storedCount).toBe(1)
      expect(
        await store.isAuthorized({
          ...identity,
          collection: 'product',
          at: '2026-11-07T10:10:00.000Z',
        }),
      ).toBe(true)
      await expect(store.purgeExpired('invalid')).rejects.toThrow()
    } finally {
      await pg.close()
    }
  })

  it('fair keyset windows visit all tenant connections without skipping the middle eight', async () => {
    const { pg, store } = await initialized()
    try {
      for (let i = 1; i <= 12; i++) {
        const connectionId = 'conn_' + String(i).padStart(2, '0')
        await pg.db.insert(s.connections).values({
          id: connectionId,
          workspaceId: 'ws_a',
          kind: 'business',
          position: i,
          providerKey: 'rest-api',
          providerVersion: '1',
          displayName: 'Archive ' + i,
          accountDescriptor: 'tenant',
          category: 'accounting',
          capabilities: {},
          status: 'healthy',
          config: { template: 'moysklad' },
        })
        await store.grant({
          workspaceId: 'ws_a',
          connectionId,
          approvedBy: 'owner_a',
          approvedAt: at,
          expiresAt: '2026-12-01T10:00:00.000Z',
          collections: ['product'],
        })
      }
      let after: { workspaceId: string; connectionId: string } | undefined
      const seen: string[] = []
      for (let batch = 0; batch < 4; batch++) {
        const result = await store.pendingPageWindow(at, 4, after)
        const keys = result.pages.map((p) => p.connectionId)
        seen.push(...keys)
        if (batch < 3) {
          expect(keys).toHaveLength(4)
          expect(result.nextAfter?.connectionId).toBe(keys.at(-1))
        }
        after = result.nextAfter ?? undefined
        if (batch === 3) expect(result.pages).toEqual([])
      }
      expect(seen).toEqual(
        Array.from({ length: 12 }, (_, i) => 'conn_' + String(i + 1).padStart(2, '0')),
      )
      await expect(store.pendingPageWindow('invalid', 4)).rejects.toThrow()
    } finally {
      await pg.close()
    }
  })
})

describe('retail position import coverage without decrypting provider records', () => {
  it('distinguishes scheduled, unfinished and exhausted line items within an active grant', async () => {
    const { pg, store } = await initialized()
    try {
      const document = '12345678-1234-1234-1234-123456789abc'
      const scope = moyskladArchivePositionsKey('retaildemand', document)!
      expect(
        await store.retailPositionCoverage({
          ...identity,
          collection: 'retaildemand',
          at,
        }),
      ).toBeNull()
      await store.grant({
        ...identity,
        approvedBy: 'owner',
        approvedAt: at,
        expiresAt: '2026-12-01T10:00:00.000Z',
        collections: ['retaildemand'],
      })
      expect(
        await store.retailPositionCoverage({
          ...identity,
          collection: 'retailsalesreturn',
          at,
        }),
      ).toBeNull()
      expect(
        await store.commitPage({
          ...identity,
          collection: 'retaildemand',
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [
            {
              id: document,
              value: { id: document, applicable: true, agent: { name: 'PRIVATE CUSTOMER NAME' } },
            },
          ],
        }),
      ).toBe(true)
      expect(
        await store.retailPositionCoverage({
          ...identity,
          collection: 'retaildemand',
          at,
        }),
      ).toEqual({
        documentsScheduled: 1,
        documentsReadToEnd: 0,
        documentsPending: 1,
        storedPositionRows: 0,
        providerPositionsReconciled: false,
      })
      expect(
        await store.commitPage({
          ...identity,
          collection: scope,
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [
            {
              id: 'position-1',
              value: { id: 'position-1', quantity: 2, agent: { name: 'PRIVATE CUSTOMER NAME' } },
            },
          ],
        }),
      ).toBe(true)
      const evidence = await store.retailPositionCoverage({
        ...identity,
        collection: 'retaildemand',
        at,
      })
      expect(evidence).toEqual({
        documentsScheduled: 1,
        documentsReadToEnd: 1,
        documentsPending: 0,
        storedPositionRows: 1,
        providerPositionsReconciled: false,
      })
      expect(JSON.stringify(evidence)).not.toContain('PRIVATE CUSTOMER NAME')
      expect(
        await store.retailPositionCoverage({
          ...identity,
          workspaceId: 'foreign',
          collection: 'retaildemand',
          at,
        }),
      ).toBeNull()
      await store.revoke({ ...identity, at: '2026-11-06T11:00:00.000Z' })
      expect(
        await store.retailPositionCoverage({
          ...identity,
          collection: 'retaildemand',
          at: '2026-11-06T11:00:01.000Z',
        }),
      ).toBeNull()
    } finally {
      await pg.close()
    }
  })
})

describe('MoySklad stable parent rescan purges orphaned nested documents', () => {
  const doc = '12345678-1234-1234-1234-123456789abc'
  const nested = moyskladArchivePositionsKey('retaildemand', doc)!
  const initial = '2026-11-06T10:00:00.000Z'
  const scanned = '2026-11-08T10:01:00.000Z'
  const consent = async (store: DrizzleMoyskladReadStore) =>
    store.grant({
      ...identity,
      approvedBy: initial,
      approvedAt: initial,
      expiresAt: '2026-12-01T10:00:00.000Z',
      collections: ['retaildemand'],
    })

  const parentPage = (
    checkedAt: string,
    rows: Array<{ id: string; value: Record<string, unknown> }>,
    reportedTotal: number,
    expectedOffset = 0,
    nextOffset: number | null = null,
  ) => ({
    ...identity,
    collection: 'retaildemand',
    expectedOffset,
    nextOffset,
    reportedTotal,
    checkedAt,
    rows,
  })
  const positionPage = (checkedAt: string) => ({
    ...identity,
    collection: nested,
    expectedOffset: 0,
    nextOffset: null,
    reportedTotal: 1,
    checkedAt,
    rows: [
      {
        id: 'pos-1',
        value: { id: 'pos-1', quantity: 2, agent: { name: 'PRIVATE CUSTOMER NAME' } },
      },
    ],
  })

  it('atomically removes stored positions and progress after a stable provider deletion and refuses delayed pages', async () => {
    const { pg, store } = await initialized()
    try {
      await consent(store)
      expect(
        await store.commitPage(
          parentPage(initial, [{ id: doc, value: { id: doc, name: 'PRIVATE ORDER NAME' } }], 1),
        ),
      ).toBe(true)
      expect(await store.commitPage(positionPage(initial))).toBe(true)
      expect((await store.coverage({ ...identity, collection: nested })).storedCount).toBe(1)
      expect(
        (
          await store.retailPositionCoverage({
            ...identity,
            collection: 'retaildemand',
            at: initial,
          })
        )?.documentsReadToEnd,
      ).toBe(1)

      expect(await store.startRescans('2026-11-08T10:00:00.000Z', 60_000)).toBeGreaterThanOrEqual(1)
      expect((await store.coverage({ ...identity, collection: 'retaildemand' })).pass).toBe(2)
      expect(await store.commitPage(parentPage(scanned, [], 0))).toBe(true)
      expect(await store.coverage({ ...identity, collection: 'retaildemand' })).toMatchObject({
        storedCount: 0,
        deletedCount: 1,
        lastTombstoned: 1,
        state: 'page_exhausted_unverified',
        complete: false,
      })
      expect((await store.coverage({ ...identity, collection: nested })).storedCount).toBe(0)
      const after = await store.retailPositionCoverage({
        ...identity,
        collection: 'retaildemand',
        at: scanned,
      })
      expect(after).toMatchObject({
        documentsScheduled: 0,
        documentsReadToEnd: 0,
        storedPositionRows: 0,
        providerPositionsReconciled: false,
      })
      // The parent tombstone makes the old in-flight page invalid even after
      // cleanup removed its progress row.
      expect(await store.commitPage(positionPage('2026-11-08T10:02:00.000Z'))).toBe(false)
      expect((await store.coverage({ ...identity, collection: nested })).storedCount).toBe(0)
      const existing = await pg.db.select().from(s.moyskladReadObjects)
      expect(existing.some((row) => row.collection === nested)).toBe(false)
      expect(JSON.stringify(existing)).not.toContain('PRIVATE CUSTOMER NAME')
    } finally {
      await pg.close()
    }
  })

  it('re-queues positions when the removed document returns in a later full stable pass', async () => {
    const { pg, store } = await initialized()
    try {
      await consent(store)
      expect(
        await store.commitPage(parentPage(initial, [{ id: doc, value: { id: doc } }], 1)),
      ).toBe(true)
      expect(await store.commitPage(positionPage(initial))).toBe(true)
      await store.startRescans('2026-11-08T10:00:00.000Z', 60_000)
      expect(await store.commitPage(parentPage(scanned, [], 0))).toBe(true)
      expect((await store.coverage({ ...identity, collection: nested })).storedCount).toBe(0)

      await store.startRescans('2026-11-10T10:00:00.000Z', 60_000)
      expect(
        await store.commitPage(
          parentPage('2026-11-10T10:01:00.000Z', [{ id: doc, value: { id: doc } }], 1),
        ),
      ).toBe(true)
      expect((await store.coverage({ ...identity, collection: 'retaildemand' })).storedCount).toBe(
        1,
      )
      expect(
        (
          await store.retailPositionCoverage({
            ...identity,
            collection: 'retaildemand',
            at: '2026-11-10T10:01:00.000Z',
          })
        )?.documentsScheduled,
      ).toBe(1)
      expect(await store.commitPage(positionPage('2026-11-10T10:02:00.000Z'))).toBe(true)
      expect((await store.coverage({ ...identity, collection: nested })).storedCount).toBe(1)
    } finally {
      await pg.close()
    }
  })

  it('removes encrypted orphan rows left behind by an older archive version', async () => {
    const { pg, store, cipher } = await initialized()
    try {
      await consent(store)
      expect(
        await store.commitPage(parentPage(initial, [{ id: doc, value: { id: doc } }], 1)),
      ).toBe(true)
      expect(await store.commitPage(positionPage(initial))).toBe(true)
      await store.startRescans('2026-11-08T10:00:00.000Z', 60_000)
      expect(await store.commitPage(parentPage(scanned, [], 0))).toBe(true)

      // Simulate a stored orphan from a previous software version. A later
      // stable pass must purge it even though this parent is ALREADY tombstoned.
      const id = { ...identity, collection: nested, providerId: 'legacy-position' }
      await pg.db.insert(s.moyskladReadObjects).values({
        ...id,
        ...cipher.seal(id, { id: 'legacy-position', privateCustomer: 'SENSITIVE OLD DOCUMENT' }),
        seenAt: scanned,
        lastSeenPass: 1,
        deletedAt: null,
      })
      await pg.db.insert(s.moyskladReadProgress).values({
        ...identity,
        collection: nested,
        checkedAt: scanned,
        state: 'page_exhausted_unverified',
      })
      expect((await store.coverage({ ...identity, collection: nested })).storedCount).toBe(1)
      await store.startRescans('2026-11-10T10:00:00.000Z', 60_000)
      expect(await store.commitPage(parentPage('2026-11-10T10:01:00.000Z', [], 0))).toBe(true)
      expect((await store.coverage({ ...identity, collection: nested })).storedCount).toBe(0)
      const encrypted = await pg.db.select().from(s.moyskladReadObjects)
      expect(encrypted.some((row) => row.collection === nested)).toBe(false)
      const coverage = await store.retailPositionCoverage({
        ...identity,
        collection: 'retaildemand',
        at: '2026-11-10T10:02:00.000Z',
      })
      expect(coverage?.storedPositionRows).toBe(0)
      expect(coverage?.documentsScheduled).toBe(0)
    } finally {
      await pg.close()
    }
  })

  it('never deletes positions on an unstable provider-total pass', async () => {
    const { pg, store } = await initialized()
    try {
      await consent(store)
      expect(
        await store.commitPage(parentPage(initial, [{ id: doc, value: { id: doc } }], 1)),
      ).toBe(true)
      expect(await store.commitPage(positionPage(initial))).toBe(true)
      await store.startRescans('2026-11-08T10:00:00.000Z', 60_000)
      // Total moved during the same pass. Any missing document is UNKNOWN,
      // not proven deleted. Keep its encrypted positions intact.
      expect(await store.commitPage(parentPage('2026-11-08T10:01:00.000Z', [], 1, 0, 1))).toBe(true)
      expect(await store.commitPage(parentPage('2026-11-08T10:02:00.000Z', [], 2, 1, null))).toBe(
        true,
      )
      expect((await store.coverage({ ...identity, collection: 'retaildemand' })).state).toBe(
        'provider_total_changed',
      )
      expect((await store.coverage({ ...identity, collection: nested })).storedCount).toBe(1)
      expect((await store.coverage({ ...identity, collection: 'retaildemand' })).storedCount).toBe(
        1,
      )
    } finally {
      await pg.close()
    }
  })
})

describe('MoySklad archive reads for Ask facts (11.11)', () => {
  it('decrypts only granted collections and their document lines, and nothing after revoke', async () => {
    const { pg, store } = await initialized()
    const doc = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    try {
      await store.grant({
        ...identity,
        approvedBy: 'owner_1',
        approvedAt: at,
        expiresAt: '2026-12-01T10:00:00.000Z',
        collections: ['product', 'retaildemand'],
      })
      expect(
        await store.commitPage({
          ...identity,
          collection: 'product',
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 3,
          checkedAt: at,
          rows: ['p-1', 'p-2', 'p-3'].map((id) => ({ id, value: { id, name: 'Item ' + id } })),
        }),
      ).toBe(true)
      expect(
        await store.commitPage({
          ...identity,
          collection: 'retaildemand',
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [{ id: doc, value: { id: doc, applicable: true } }],
        }),
      ).toBe(true)
      expect(
        await store.commitPage({
          ...identity,
          collection: `positions:retaildemand:${doc}`,
          expectedOffset: 0,
          nextOffset: null,
          reportedTotal: 1,
          checkedAt: at,
          rows: [{ id: 'line-1', value: { id: 'line-1', quantity: 2 } }],
        }),
      ).toBe(true)
      const later = '2026-11-07T10:00:00.000Z'
      const first = await store.openCollectionForAsk({
        ...identity,
        collection: 'product',
        at: later,
        limit: 2,
      })
      expect(first?.rows.map((row) => row.value['name'])).toEqual(['Item p-1', 'Item p-2'])
      expect(first?.more).toBe(true)
      const second = await store.openCollectionForAsk({
        ...identity,
        collection: 'product',
        at: later,
        limit: 2,
        afterId: 'p-2',
      })
      expect(second).toMatchObject({ rows: [{ id: 'p-3' }], more: false })
      expect(
        await store.openCollectionForAsk({
          ...identity,
          collection: 'customerorder',
          at: later,
          limit: 10,
        }),
      ).toBeNull()
      expect(
        await store.openPositionsForAsk({
          ...identity,
          collection: 'retaildemand',
          documentIds: [doc],
          at: later,
        }),
      ).toEqual([{ documentId: doc, value: { id: 'line-1', quantity: 2 } }])
      expect(
        await store.openCollectionForAsk({
          ...identity,
          workspaceId: 'ws_other',
          collection: 'product',
          at: later,
          limit: 10,
        }),
      ).toBeNull()
      await store.revoke({ ...identity, at: later })
      expect(
        await store.openCollectionForAsk({
          ...identity,
          collection: 'product',
          at: later,
          limit: 10,
        }),
      ).toBeNull()
      expect(
        await store.openPositionsForAsk({
          ...identity,
          collection: 'retaildemand',
          documentIds: [doc],
          at: later,
        }),
      ).toBeNull()
    } finally {
      await pg.close()
    }
  })
})
