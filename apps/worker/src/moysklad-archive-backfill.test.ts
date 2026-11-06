import {
  connections, createPgliteDb, DrizzleMoyskladReadStore, MoyskladReadCipher,
  moyskladReadObjects, workspaces,
} from '@aera/db'
import { parseRestConfig, type EgressPolicy, type RestTransport } from '@aera/connector-rest'
import type { Connection } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it, vi } from 'vitest'
import { archiveBatch, MoyskladOwnerConsentedBackfill } from './moysklad-archive-backfill'

const time = '2026-11-06T12:00:00.000Z'
const identity = { workspaceId: 'ws_a', connectionId: 'conn_moy' }
const token = 'never-return-the-secret'
const egress = { allowlist: ['api.moysklad.ru'] } as EgressPolicy

async function fixture(options: { consent?: boolean; frozen?: boolean; responseStatus?: number } = {}) {
  const pg = await createPgliteDb()
  const parsed = parseRestConfig({
    baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
    template: 'moysklad', auth: { kind: 'bearer' },
    resources: [{ key: 'orders', entityType: 'order',
      path: '/entity/customerorder', idPath: 'id' }],
  })
  if (!parsed.ok) throw new Error('Fixture parser failed')
  await pg.db.insert(workspaces).values({
    id: 'ws_a', name: 'Owner A', baseCurrency: 'RUB',
    timezone: 'Europe/Moscow', locale: 'ru',
  })
  await pg.db.insert(connections).values({
    id: 'conn_moy', workspaceId: 'ws_a', kind: 'business', position: 0,
    providerKey: 'rest-api', providerVersion: '1',
    displayName: 'MoySklad fixture', accountDescriptor: 'example',
    category: 'accounting', capabilities: {}, config: parsed.value, status: 'healthy',
  })
  const archive = new DrizzleMoyskladReadStore(
    pg.db, new MoyskladReadCipher(Buffer.alloc(32, 9).toString('base64')),
  )
  if (options.consent) await archive.grant({
    ...identity, approvedBy: 'owner_a', approvedAt: time,
    expiresAt: '2026-11-08T12:00:00.000Z', collections: ['product'],
  })
  const getConnection = vi.fn(async () => ({
    ...identity, providerKey: 'rest-api',
    config: parsed.value, health: { status: 'healthy' },
  } as unknown as Connection))
  const repo = {
    workspaceId: 'ws_a', getConnection,
  } as unknown as WorkspaceRepository
  const get = vi.fn(async () => ({ token }))
  const runtime = {
    store: { forWorkspace: async (workspaceId: string) => {
      if (workspaceId !== 'ws_a') throw new Error('CROSS_WORKSPACE_DENIED')
      return repo
    } },
    vault: { get },
  } as unknown as IntegrationRuntime
  const requests: Array<{ method: string | undefined; path: string; token?: string }> = []
  const transport: RestTransport = async (request) => {
    requests.push({
      method: request.method, path: request.url.pathname,
      token: request.headers?.['authorization'],
    })
    if (options.responseStatus && options.responseStatus !== 200)
      return {
        status: options.responseStatus,
        headers: options.responseStatus === 429 ? { 'x-lognex-retry-after': '2500' } : {},
        body: null, bytes: 0, durationMs: 1,
      }
    return {
      status: 200, headers: {},
      body: { meta: { size: 1 }, rows: [{
        id: 'p1', name: 'Sensitive full-fidelity customer data',
      }] },
      bytes: 200, durationMs: 1,
    }
  }
  const worker = new MoyskladOwnerConsentedBackfill({
    db: pg.db, archive, runtime, egress,
    transport,
    now: () => new Date('2026-11-06T12:01:00.000Z'),
    allowed: async () => !options.frozen,
  })
  return { pg, worker, archive, requests, get, getConnection }
}

describe('MoySklad automatic encrypted read archive', () => {
  it('validates provider schema before accepting arbitrary raw records', () => {
    expect(archiveBatch({ meta: { size: 17 } }, [
      { id: 'p1', name: 'private' },
    ])).toMatchObject({ reportedTotal: 17, rows: [{ id: 'p1' }] })
    for (const rows of [[{}], [null], [5], [{ id: '' }],
      [{ id: 'p1' }, { id: 'p1' }], [['untrusted']]]) {
      expect(() => archiveBatch({}, rows)).toThrow('MOYSKLAD_ARCHIVE_SCHEMA_INVALID')
    }
    expect(archiveBatch({ meta: { size: '100' } }, []).reportedTotal).toBeNull()
  })

  it('does not call a provider or vault without current owner consent', async () => {
    const { pg, worker, requests, get, getConnection } = await fixture()
    try {
      expect(await worker.tick()).toBe(0)
      expect(getConnection).not.toHaveBeenCalled()
      expect(get).not.toHaveBeenCalled()
      expect(requests).toHaveLength(0)
    } finally { await pg.close() }
  })

  it('keeps frozen workspaces read-only at rest with no archive ingestion', async () => {
    const { pg, worker, requests, get } = await fixture({ consent: true, frozen: true })
    try {
      expect(await worker.tick()).toBe(0)
      expect(get).not.toHaveBeenCalled()
      expect(requests).toHaveLength(0)
    } finally { await pg.close() }
  })

  it('automatically saves one authorized GET page encrypted and never claims 100% coverage', async () => {
    const { pg, worker, archive, requests, get } = await fixture({ consent: true })
    try {
      expect(await worker.tick()).toBe(1)
      expect(await worker.tick()).toBe(0)
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({
        method: 'GET',
        path: '/api/remap/1.2/entity/product',
        token: 'Bearer ' + token,
      })
      expect(get).toHaveBeenCalledTimes(1)
      const coverage = await archive.coverage({ ...identity, collection: 'product' })
      expect(coverage).toMatchObject({
        state: 'page_exhausted_unverified', storedCount: 1,
        reportedTotal: 1, complete: false, coveragePercent: null,
      })
      const rows = await pg.db.select().from(moyskladReadObjects)
      expect(rows[0]?.ciphertext).not.toContain('Sensitive full-fidelity customer data')
    } finally { await pg.close() }
  })

  it('uses cooldown on provider 403/429 without making false archive progress', async () => {
    for (const status of [403, 429]) {
      const { pg, worker, archive, requests } = await fixture({
        consent: true, responseStatus: status,
      })
      try {
        expect(await worker.tick()).toBe(0)
        expect(await worker.tick()).toBe(0)
        expect(requests).toHaveLength(1)
        expect((await archive.coverage({ ...identity, collection: 'product' })).storedCount).toBe(0)
      } finally { await pg.close() }
    }
  })
})
