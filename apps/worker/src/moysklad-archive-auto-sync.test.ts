import { ConnectorError } from '@aera/connector-sdk'
import { parseRestConfig, type EgressPolicy, type RestTransport } from '@aera/connector-rest'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it, vi } from 'vitest'
import {
  MOYSKLAD_ARCHIVE_RESCAN_MS,
  MoyskladArchiveAutoSync,
  providerArchivePage,
  type ArchivePageAuthority,
  type PendingArchivePage,
  type ReadArchivePage,
} from './moysklad-archive-auto-sync'

const at = new Date('2026-11-06T10:00:00.000Z')
const pending: PendingArchivePage = {
  workspaceId: 'ws_a',
  connectionId: 'conn_a',
  collection: 'product',
  nextOffset: 0,
  approvedAt: '2026-11-06T09:00:00.000Z',
}
const page = {
  ...pending,
  expectedOffset: pending.nextOffset,
  nextOffset: null,
  reportedTotal: 1,
  checkedAt: at.toISOString(),
  consentApprovedAt: pending.approvedAt,
  rows: [{ id: 'p1', value: { id: 'p1', name: 'private sample' } }],
}

function setup(
  overrides: {
    authorized?: boolean
    workspaceAllowed?: boolean
    commit?: boolean
    pageCount?: number
  } = {},
) {
  const pendingPageWindow = vi.fn(async () => ({
    pages: overrides.pageCount === 0 ? [] : [pending],
    nextAfter: null,
  }))
  const isAuthorized = vi.fn(async () => overrides.authorized ?? true)
  const commitPage = vi.fn(async () => overrides.commit ?? true)
  const readPage = vi.fn(async () => page)
  const isWorkspaceAllowed = vi.fn(async () => overrides.workspaceAllowed ?? true)
  const store = { pendingPageWindow, isAuthorized, commitPage } as ArchivePageAuthority
  const worker = new MoyskladArchiveAutoSync(
    store,
    readPage as ReadArchivePage,
    isWorkspaceAllowed,
    () => at,
  )
  return { worker, pendingPageWindow, isAuthorized, commitPage, readPage, isWorkspaceAllowed }
}

describe('MoySklad opt-in auto-sync boundary', () => {
  it('fetches a bounded page only for independently consented, non-frozen tenant', async () => {
    const s = setup()
    expect(await s.worker.tick()).toEqual({ committed: 1, rejected: 0, deferred: 0 })
    expect(s.pendingPageWindow).toHaveBeenCalledWith(at.toISOString(), 4, undefined, 0)
    expect(s.isWorkspaceAllowed).toHaveBeenCalledWith('ws_a')
    expect(s.isAuthorized).toHaveBeenCalledWith({
      ...pending,
      at: at.toISOString(),
    })
    expect(s.readPage).toHaveBeenCalledOnce()
    expect(s.commitPage).toHaveBeenCalledWith({
      ...page,
      committedAt: at.toISOString(),
    })
    expect(JSON.stringify(await s.worker.tick())).not.toContain('private sample')
  })

  it('never calls vault/provider when scoped consent is missing or billing workspace is frozen', async () => {
    for (const overrides of [{ authorized: false }, { workspaceAllowed: false }]) {
      const s = setup(overrides)
      const outcome = await s.worker.tick()
      expect(outcome.committed).toBe(0)
      expect(s.readPage).not.toHaveBeenCalled()
      expect(s.commitPage).not.toHaveBeenCalled()
    }
  })

  it('treats a stale concurrent cursor as a rejected commit, never a second write', async () => {
    const s = setup({ commit: false })
    expect(await s.worker.tick()).toEqual({ committed: 0, rejected: 1, deferred: 0 })
    expect(s.commitPage).toHaveBeenCalledTimes(1)
  })

  it('uses a fixed GET URL to read auto-scheduled positions, never arbitrary provider paths', async () => {
    const doc = 'b18b7b90-4493-4e53-a721-c0e44b0b9e05'
    const pos = '51c380cf-97ef-469f-b650-b441ea7c4186'
    const config = parseRestConfig({
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      template: 'moysklad',
      auth: { kind: 'bearer' },
      resources: [
        { key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' },
      ],
    })
    if (!config.ok) throw new Error('Fixture REST config rejected')
    const vaultCalls: unknown[] = []
    const runtime = {
      store: {
        forWorkspace: async () => ({
          getConnection: async () => ({
            providerKey: 'rest-api',
            health: { status: 'healthy' },
            config: config.value,
          }),
          listConnectionPauses: async () => [],
        }),
      },
      vault: {
        get: async (_repo: unknown, key: unknown) => {
          vaultCalls.push(key)
          return { token: 'private-test-token' }
        },
      },
    } as unknown as IntegrationRuntime
    const paths: string[] = []
    const transport: RestTransport = async (request) => {
      paths.push(request.url.pathname)
      return {
        status: 200,
        headers: {},
        body: { meta: { size: 1 }, rows: [{ id: pos, quantity: 2 }] },
        bytes: 140,
        durationMs: 1,
      }
    }
    const read = providerArchivePage(
      runtime,
      { allowlist: ['api.moysklad.ru'] } as EgressPolicy,
      transport,
    )
    const received = await read(
      {
        ...pending,
        collection: 'positions:customerorder:' + doc,
      },
      at,
    )
    expect(received).toMatchObject({
      collection: 'positions:customerorder:' + doc,
      reportedTotal: 1,
      rows: [{ id: pos, value: { id: pos, quantity: 2 } }],
    })
    expect(paths).toEqual(['/api/remap/1.2/entity/customerorder/' + doc + '/positions'])
    expect(vaultCalls).toHaveLength(1)
    const invalid = await expect(
      read(
        {
          ...pending,
          collection: 'positions:customerorder:../../secrets',
        },
        at,
      ),
    ).rejects.toThrow()
    expect(paths).toHaveLength(1)
    expect(vaultCalls).toHaveLength(1)
    void invalid
  })

  it('normalizes stock/all report rows for encrypted import with no arbitrary sort', async () => {
    const sku = '94975104-3cad-11e8-1e44-bd4d00000084'
    const config = parseRestConfig({
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      template: 'moysklad',
      auth: { kind: 'bearer' },
      resources: [
        { key: 'stock', entityType: 'product_or_service', path: '/report/stock/all', idPath: 'id' },
      ],
    })
    if (!config.ok) throw new Error('Fixture config rejected')
    const runtime = {
      store: {
        forWorkspace: async () => ({
          getConnection: async () => ({
            providerKey: 'rest-api',
            health: { status: 'healthy' },
            config: config.value,
          }),
          listConnectionPauses: async () => [],
        }),
      },
      vault: { get: async () => ({ token: 'private-stock-token' }) },
    } as unknown as IntegrationRuntime
    const paths: string[] = []
    const transport: RestTransport = async (request) => {
      paths.push(request.url.toString())
      return {
        status: 200,
        headers: {},
        body: {
          meta: { size: 1 },
          rows: [
            {
              assortmentId: sku,
              stock: 7,
              reserve: 0,
            },
          ],
        },
        bytes: 128,
        durationMs: 1,
      }
    }
    const read = providerArchivePage(
      runtime,
      {
        allowlist: ['api.moysklad.ru'],
      } as EgressPolicy,
      transport,
    )
    const result = await read({ ...pending, collection: 'stock' }, at)
    expect(result.rows).toMatchObject([
      {
        id: sku,
        value: { assortmentId: sku, id: sku, stock: 7 },
      },
    ])
    expect(paths).toHaveLength(1)
    expect(paths[0]).toContain('/report/stock/all')
    expect(paths[0]).not.toContain('order=')
  })

  it('archives a consented MoySklad collection with the same Basic login credentials as its source', async () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      template: 'moysklad',
      auth: { kind: 'basic' },
      resources: [
        { key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' },
      ],
    })
    if (!parsed.ok) throw new Error('Fixture REST config rejected')
    const runtime = {
      store: {
        forWorkspace: async () => ({
          getConnection: async () => ({
            providerKey: 'rest-api',
            health: { status: 'healthy' },
            config: parsed.value,
          }),
          listConnectionPauses: async () => [],
        }),
      },
      vault: {
        get: async () => ({
          username: 'test-user@example.invalid',
          password: 'test-password',
        }),
      },
    } as unknown as IntegrationRuntime
    const headers: string[] = []
    const transport: RestTransport = async (request) => {
      expect(request.url.origin).toBe('https://api.moysklad.ru')
      expect(request.url.pathname).toBe('/api/remap/1.2/entity/product')
      headers.push(request.headers.authorization ?? '')
      return {
        status: 200,
        headers: {},
        body: { meta: { size: 1 }, rows: [{ id: 'fixture-product', name: 'Fixture' }] },
        bytes: 100,
        durationMs: 1,
      }
    }
    const read = providerArchivePage(
      runtime,
      { allowlist: ['api.moysklad.ru'] } as EgressPolicy,
      transport,
    )
    const result = await read({ ...pending, collection: 'product' }, at)
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]?.id).toBe('fixture-product')
    expect(headers).toEqual([
      `Basic ${Buffer.from('test-user@example.invalid:test-password').toString('base64')}`,
    ])
    expect(JSON.stringify(result)).not.toContain('test-password')
  })

  it('backs off on provider 429 without immediately requesting the same credentials twice', async () => {
    const s = setup()
    s.readPage.mockRejectedValueOnce(
      new ConnectorError('RATE_LIMITED', 'rate', {
        retryAfterSeconds: 120,
      }),
    )
    expect(await s.worker.tick()).toMatchObject({ committed: 0, deferred: 1 })
    expect(await s.worker.tick()).toMatchObject({ committed: 0, deferred: 1 })
    expect(s.readPage).toHaveBeenCalledTimes(1)
  })

  it('does not overlap archive scans and returns safely after a transient failure', async () => {
    let resolve!: (value: typeof page) => void
    const s = setup()
    s.readPage.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r
        }),
    )
    const running = s.worker.tick()
    expect(await s.worker.tick()).toEqual({ committed: 0, rejected: 0, deferred: 0 })
    // The first tick reaches the provider read only after its own awaited checks.
    await vi.waitFor(() => expect(s.readPage).toHaveBeenCalledTimes(1))
    resolve(page)
    expect((await running).committed).toBe(1)
    expect(s.readPage).toHaveBeenCalledTimes(1)
  })

  it('does nothing when no collection has been consented', async () => {
    const s = setup({ pageCount: 0 })
    expect(await s.worker.tick()).toEqual({ committed: 0, rejected: 0, deferred: 0 })
    expect(s.isAuthorized).not.toHaveBeenCalled()
    expect(s.readPage).not.toHaveBeenCalled()
  })

  it('asks the store to start the daily re-scan before reading pages', async () => {
    const s = setup({ pageCount: 0 })
    const startRescans = vi.fn(async () => 0)
    const worker = new MoyskladArchiveAutoSync(
      {
        pendingPageWindow: s.pendingPageWindow,
        isAuthorized: s.isAuthorized,
        commitPage: s.commitPage,
        startRescans,
      },
      s.readPage,
      async () => true,
      () => new Date('2026-11-06T10:00:00.000Z'),
    )
    await worker.tick()
    expect(startRescans).toHaveBeenCalledWith(
      '2026-11-06T10:00:00.000Z',
      MOYSKLAD_ARCHIVE_RESCAN_MS,
    )
  })
})
