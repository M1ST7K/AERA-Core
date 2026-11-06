import { describe, expect, it, vi } from 'vitest'
import { parseRestConfig, type EgressPolicy, type RestTransport } from '@aera/connector-rest'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { WorkspaceRepository } from '@aera/ingestion'
import { MoyskladArchiveAutoBackfill } from './moysklad-archive-backfill'

const AT = new Date('2026-11-06T12:00:00.000Z')
const TOKEN = 'private-vault-token'
const grant = {
  workspaceId: 'ws_a', connectionId: 'conn_a', approvedAt: '2026-11-06T11:59:00.000Z',
  collections: ['product'],
}

function fixture(opts: {
  consent?: boolean; frozen?: boolean; paused?: boolean; status?: number;
  records?: unknown[]; collection?: string; wrongConnection?: boolean;
} = {}) {
  const parsed = parseRestConfig({
    baseUrl: 'https://api.moysklad.ru/api/remap/1.2', template: 'moysklad',
    auth: { kind: 'bearer' }, resources: [{
      key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id',
    }],
  })
  if (!parsed.ok) throw new Error('Invalid fixture')
  const getConnection = vi.fn(async () => ({
    id: opts.wrongConnection ? 'other' : 'conn_a', workspaceId: 'ws_a',
    providerKey: 'rest-api', health: { status: 'healthy' }, config: parsed.value,
  }))
  const repo = {
    workspaceId: 'ws_a', getConnection,
    listConnectionPauses: async () => opts.paused ? [{ connectionId: 'conn_a' }] : [],
  } as unknown as WorkspaceRepository
  const get = vi.fn(async () => ({ token: TOKEN }))
  const runtime = {
    store: { forWorkspace: async () => repo }, vault: { get },
  } as unknown as IntegrationRuntime
  const activeConsentsPage = vi.fn(async () =>
    opts.consent === false ? [] : [{ ...grant, collections: [opts.collection ?? 'product'] }])
  const connectionProgress = vi.fn(async () => [])
  const isAuthorized = vi.fn(async () => opts.consent !== false)
  const commitPage = vi.fn(async () => true)
  const requests: Array<{ method?: string; path: string; authorization?: string }> = []
  const transport: RestTransport = async (request) => {
    requests.push({ method: request.method, path: request.url.pathname,
      authorization: request.headers?.['authorization'] })
    return opts.status && opts.status !== 200
      ? { status: opts.status, headers: {}, body: null, bytes: 0, durationMs: 1 }
      : { status: 200, headers: {},
        body: { meta: { size: 1 }, rows: opts.records ??
          [{ id: 'p1', name: 'Sensitive client' }] }, bytes: 120, durationMs: 1 }
  }
  const worker = new MoyskladArchiveAutoBackfill({
    activeConsentsPage, connectionProgress, isAuthorized, commitPage,
  } as never, runtime, { allowlist: ['api.moysklad.ru'] } as EgressPolicy, {
    now: () => AT, maxPages: 1, transport,
    workspaceAllowed: async () => !opts.frozen,
  })
  return { worker, get, requests, commitPage }
}

describe('MoySklad encrypted auto backfill, explicit owner consent', () => {
  it('archives only one authorized GET page and binds the exact consent revision', async () => {
    const f = fixture()
    expect(await f.worker.tick()).toMatchObject({ attemptedPages: 1, committedPages: 1 })
    expect(f.requests).toEqual([{
      method: 'GET', path: '/api/remap/1.2/entity/product',
      authorization: 'Bearer ' + TOKEN,
    }])
    expect(f.commitPage).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws_a', connectionId: 'conn_a', collection: 'product',
      consentApprovedAt: grant.approvedAt, expectedOffset: 0, reportedTotal: 1,
      rows: [{ id: 'p1', value: { id: 'p1', name: 'Sensitive client' } }],
    }))
  })
  it('denies vault access without consent, during freeze, pause, wrong identity or report shape', async () => {
    for (const opts of [
      { consent: false }, { frozen: true }, { paused: true },
      { wrongConnection: true }, { collection: 'stock' },
    ]) {
      const f = fixture(opts)
      expect((await f.worker.tick()).attemptedPages).toBe(0)
      expect(f.get).not.toHaveBeenCalled()
      expect(f.commitPage).not.toHaveBeenCalled()
    }
  })
  it('backs off provider 403/429 without claiming empty imported coverage', async () => {
    for (const status of [403, 429]) {
      const f = fixture({ status })
      expect((await f.worker.tick()).committedPages).toBe(0)
      expect((await f.worker.tick()).attemptedPages).toBe(0)
      expect(f.requests).toHaveLength(1)
      expect(f.commitPage).not.toHaveBeenCalled()
    }
  })
  it('rejects malformed and oversized rows before writing ciphertext', async () => {
    for (const records of [[{ id: '' }], [[0]], [{ id: 'p1', name: 'a'.repeat(260_000) }]]) {
      const f = fixture({ records })
      await expect(f.worker.tick()).rejects.toThrow('MOYSKLAD_ARCHIVE_SWEEP_FAILED')
      expect(f.commitPage).not.toHaveBeenCalled()
    }
  })
})
