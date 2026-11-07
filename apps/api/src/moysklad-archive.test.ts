import type { DrizzleMoyskladReadStore } from '@aera/db'
import { parseRestConfig, type EgressPolicy, type RestTransport } from '@aera/connector-rest'
import type { Connection, WorkspacePermission, WorkspaceRole } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { HttpError, type Env } from './http'
import { registerMoyskladArchiveRoutes } from './moysklad-archive'

const BASE = 'https://api.moysklad.ru/api/remap/1.2'
const TOKEN = 'vault-secret-do-not-export'
const AT = new Date('2026-11-06T12:00:00.000Z')
const root = '/workspaces/ws_a/connections/conn_a/moysklad/archive'

const connectionFor = (template = 'moysklad', basic = false) => {
  const parsed = parseRestConfig({
    baseUrl: BASE, template, auth: { kind: basic ? 'basic' : 'bearer' },
    resources: [{ key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' }],
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  return {
    id: 'conn_a', providerKey: 'rest-api', workspaceId: 'ws_a',
    config: parsed.value, health: { status: 'healthy' },
  } as unknown as Connection
}

const providerResponse = (status: number) => ({
  status, headers: status === 429 ? { 'retry-after': '7' } : {},
  body: status === 200
    ? { meta: { size: 1 }, rows: [{ id: 'p1', name: 'Sensitive Customer Name' }] }
    : null,
  bytes: 120, durationMs: 1,
})

function setup(options: {
  role?: WorkspaceRole
  basic?: boolean
  template?: string
  access?: boolean
  providerStatus?: number
  collectionAuthorized?: boolean
  commitAccepted?: boolean
  preexistingState?: string
  providerRows?: unknown[]
  storedCount?: number
  fetchedCount?: number
  reportedTotal?: number | null
} = {}) {
  const permissions: WorkspacePermission[] = []
  const requests: Array<{ method: string | undefined; url: string; authorization: string | undefined }> = []
  const get = vi.fn(async () => options.basic ? { username: 'user', password: 'password' } : { token: TOKEN })
  const grant = vi.fn(async () => {})
  const revoke = vi.fn(async () => {})
  const isAuthorized = vi.fn(async () => options.collectionAuthorized ?? false)
  const coverage = vi.fn(async () => ({
    workspaceId: 'ws_a', connectionId: 'conn_a', collection: 'product',
    state: options.preexistingState ?? 'not_started',
    fetchedCount: options.fetchedCount ?? 0,
    nextOffset: 0, storedCount: options.storedCount ?? 0,
    reportedTotal: options.reportedTotal ?? null,
    coveragePercent: null, complete: false as const,
  }))
  const commitPage = vi.fn(async () => options.commitAccepted ?? true)
  const consentVersion = vi.fn(async () =>
    options.collectionAuthorized ? '2026-11-06T11:59:00.000Z' : null)
  const store = { grant, revoke, isAuthorized, consentVersion, coverage, commitPage } as unknown as DrizzleMoyskladReadStore
  const transport: RestTransport = async (req) => {
    requests.push({
      method: req.method, url: req.url.toString(),
      authorization: req.headers?.['authorization'],
    })
    const response = providerResponse(options.providerStatus ?? 200)
    return options.providerRows && response.status === 200
      ? { ...response, body: { meta: { size: options.providerRows.length }, rows: options.providerRows } }
      : response
  }
  const repo = {
    workspaceId: 'ws_a', getConnection: async () => connectionFor(options.template, options.basic),
  } as WorkspaceRepository
  const app = new Hono<Env>()
  app.use('*', async (c, next) => { c.set('userId', 'owner_a'); await next() })
  app.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ error: error.code }, error.status)
      : c.json({ error: 'INTERNAL' }, 500),
  )
  registerMoyskladArchiveRoutes(app, {
    store,
    runtime: { vault: { get } } as unknown as IntegrationRuntime,
    restEgress: { allowlist: ['api.moysklad.ru'] } as EgressPolicy,
    restTransport: transport,
    now: () => AT,
    access: async (_c, permission = 'workspace.read') => {
      permissions.push(permission)
      if (options.access === false) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
      return { repo, role: options.role ?? 'owner' }
    },
  })
  return { app, get, grant, revoke, isAuthorized, consentVersion, coverage, commitPage, requests, permissions }
}

const post = (app: Hono<Env>, path: string, body?: object) =>
  app.request(path, {
    method: 'POST',
    ...(body ? {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    } : {}),
  })

describe('MoySklad encrypted archive: default-off owner-only manual page boundary', () => {
  it('requires authentic owner role and rejects untrusted connection before reading the vault', async () => {
    for (const options of [
      { role: 'member' as const }, { role: 'admin' as const },
      { template: 'retailcrm' }, { access: false },
    ]) {
      const { app, get, grant, requests } = setup(options)
      const response = await post(app, root + '/consent', {
        confirmation: 'I_UNDERSTAND_ENCRYPTED_MOYSKLAD_ARCHIVE',
        collections: ['product'], retentionDays: 7,
      })
      expect([403, 404]).toContain(response.status)
      expect(get).not.toHaveBeenCalled()
      expect(grant).not.toHaveBeenCalled()
      expect(requests).toHaveLength(0)
    }
  })

  it('validates explicit owner-scoped collection list and retention bounds', async () => {
    const { app, grant, get } = setup()
    for (const body of [
      { collections: ['product'], retentionDays: 7 },
      { confirmation: 'yes', collections: ['product'], retentionDays: 7 },
      { confirmation: 'I_UNDERSTAND_ENCRYPTED_MOYSKLAD_ARCHIVE', collections: ['../../secrets'], retentionDays: 7 },
      { confirmation: 'I_UNDERSTAND_ENCRYPTED_MOYSKLAD_ARCHIVE', collections: ['product', 'product'], retentionDays: 7 },
      { confirmation: 'I_UNDERSTAND_ENCRYPTED_MOYSKLAD_ARCHIVE', collections: ['product'], retentionDays: 31 },
      { confirmation: 'I_UNDERSTAND_ENCRYPTED_MOYSKLAD_ARCHIVE', collections: ['product'], retentionDays: 0 },
    ]) {
      expect((await post(app, root + '/consent', body)).status).toBe(422)
    }
    expect(grant).not.toHaveBeenCalled()
    const ok = await post(app, root + '/consent', {
      confirmation: 'I_UNDERSTAND_ENCRYPTED_MOYSKLAD_ARCHIVE',
      collections: ['product', 'customerorder'], retentionDays: 7,
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({
      state: 'consented', collections: ['product', 'customerorder'],
      importedIntoCanonicalAnalytics: false,
    })
    expect(grant).toHaveBeenCalledWith({
      workspaceId: 'ws_a', connectionId: 'conn_a',
      approvedBy: 'owner_a', approvedAt: AT.toISOString(),
      expiresAt: '2026-11-13T12:00:00.000Z',
      collections: ['product', 'customerorder'],
    })
    expect(get).not.toHaveBeenCalled()
  })

  it('does not touch vault credentials or provider unless collection-specific consent is active', async () => {
    const { app, get, commitPage, requests, isAuthorized } = setup()
    const response = await post(app, root + '/step/product')
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: 'READ_ARCHIVE_CONSENT_REQUIRED' })
    expect(isAuthorized).toHaveBeenCalledWith({
      workspaceId: 'ws_a', connectionId: 'conn_a', collection: 'product', at: AT.toISOString(),
    })
    expect(get).not.toHaveBeenCalled()
    expect(commitPage).not.toHaveBeenCalled()
    expect(requests).toHaveLength(0)
  })

  it('saves only bounded, read-only provider pages; response never leaks source rows or token', async () => {
    const { app, get, requests, commitPage, permissions } = setup({ collectionAuthorized: true })
    const response = await post(app, root + '/step/product')
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const dto = await response.json() as Record<string, unknown>
    expect(dto).toMatchObject({
      collection: 'product', fetchedInStep: 1, complete: false,
      storedCount: 0, importedIntoCanonicalAnalytics: false,
    })
    expect(JSON.stringify(dto)).not.toContain('Sensitive Customer Name')
    expect(JSON.stringify(dto)).not.toContain(TOKEN)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).not.toBe('POST')
    expect(requests[0]?.url).toContain('/api/remap/1.2/entity/product')
    expect(requests[0]?.url).toContain('limit=100')
    expect(requests[0]?.authorization).toBe('Bearer ' + TOKEN)
    expect(get).toHaveBeenCalledTimes(1)
    expect(commitPage).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws_a', connectionId: 'conn_a', collection: 'product',
      expectedOffset: 0, nextOffset: null, reportedTotal: 1,
      rows: [{ id: 'p1', value: { id: 'p1', name: 'Sensitive Customer Name' } }],
    }))
    expect(permissions).toEqual(['integrations.manage'])
  })

  it('archives stock report rows by a safe assortment UUID without leaking payload', async () => {
    const sku = '94975104-3cad-11e8-1e44-bd4d00000084'
    const { app, commitPage, requests } = setup({
      collectionAuthorized: true,
      providerRows: [{
        meta: {
          href: 'https://api.moysklad.ru/api/remap/1.2/entity/product/' + sku + '?expand=supplier',
        },
        stock: 8, reserve: 2,
        name: 'Private stock cost data',
      }],
    })
    const response = await post(app, root + '/step/stock')
    expect(response.status).toBe(200)
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      collection: 'stock', complete: false, resourceKind: 'collection',
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toContain('/report/stock/all')
    expect(requests[0]?.url).not.toContain('order=')
    expect(commitPage).toHaveBeenCalledWith(expect.objectContaining({
      collection: 'stock',
      rows: [expect.objectContaining({
        id: sku, value: expect.objectContaining({ id: sku, stock: 8 }),
      })],
    }))
  })

  it('compares source metadata with archived counts without returning PII or claiming completeness', async () => {
    const { app, get, requests } = setup({
      collectionAuthorized: true, preexistingState: 'page_exhausted_unverified',
      fetchedCount: 1, storedCount: 1, reportedTotal: 1,
    })
    const response = await app.request(root + '/reconcile/customerorder')
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const dto = await response.json() as Record<string, unknown>
    expect(dto).toMatchObject({
      state: 'count_match_unverified', sourceTotal: 1,
      storedCount: 1, archivedReportedTotal: 1, countDifference: 0,
      sourceSnapshotGuaranteed: false, complete: false,
      importedIntoCanonicalAnalytics: false,
    })
    expect(JSON.stringify(dto)).not.toMatch(/Sensitive Customer Name|vault-secret|rows/)
    expect(requests).toHaveLength(1)
    // SafeRequest leaves method unset for GET (http.ts); anything else would be a write.
    expect(requests[0]?.method ?? 'GET').toBe('GET')
    expect(requests[0]?.url).toContain('limit=1')
    expect(get).toHaveBeenCalledOnce()
  })

  it('never uses denied source categories or source errors as a zero/complete count', async () => {
    const unconsented = setup()
    expect((await unconsented.app.request(root + '/reconcile/product')).status).toBe(403)
    expect(unconsented.get).not.toHaveBeenCalled()
    for (const status of [403, 429, 503]) {
      const s = setup({ collectionAuthorized: true, providerStatus: status })
      const response = await s.app.request(root + '/reconcile/product')
      expect(response.status).toBe(status === 403 ? 200 : status === 429 ? 429 : 502)
      if (status === 403)
        expect(await response.json()).toMatchObject({
          state: 'permission_denied', sourceTotal: null,
          countDifference: null, complete: false,
        })
    }
    const partial = setup({ collectionAuthorized: true, storedCount: 0 })
    expect(await (await partial.app.request(root + '/reconcile/customerorder')).json())
      .toMatchObject({ state: 'archive_incomplete', sourceTotal: 1, countDifference: 1 })
  })

  it('reads specific document positions with parent consent and a UUID-bound archive key', async () => {
    const { app, get, requests, commitPage } = setup({ collectionAuthorized: true })
    const documentId = '12345678-1234-1234-1234-123456789abc'
    const response = await post(app, root + '/step/customerorder/' + documentId + '/positions')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      collection: 'customerorder', documentId, resourceKind: 'positions',
      complete: false, importedIntoCanonicalAnalytics: false,
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toContain('/entity/customerorder/' + documentId + '/positions')
    // SafeRequest leaves method unset for GET (http.ts); anything else would be a write.
    expect(requests[0]?.method ?? 'GET').toBe('GET')
    expect(get).toHaveBeenCalledTimes(1)
    expect(commitPage).toHaveBeenCalledWith(expect.objectContaining({
      collection: 'positions:customerorder:' + documentId,
      expectedOffset: 0,
    }))
  })

  it('rejects invalid positions, unsupported parent and off-scope consent before vault access', async () => {
    for (const target of [
      root + '/step/customerorder/%2E%2E%2Funsafe/positions',
      root + '/step/paymentin/12345678-1234-1234-1234-123456789abc/positions',
    ]) {
      const { app, get, commitPage } = setup({ collectionAuthorized: true })
      expect((await post(app, target)).status).toBe(404)
      expect(get).not.toHaveBeenCalled()
      expect(commitPage).not.toHaveBeenCalled()
    }
    const denied = setup()
    expect((await post(denied.app,
      root + '/step/customerorder/12345678-1234-1234-1234-123456789abc/positions',
    )).status).toBe(403)
    expect(denied.get).not.toHaveBeenCalled()
  })

  it('rejects stale archive cursors and never fetches again after unverified exhaustion', async () => {
    for (const state of ['provider_total_changed', 'page_exhausted_unverified']) {
      const { app, get, requests } = setup({ collectionAuthorized: true, preexistingState: state })
      expect((await post(app, root + '/step/product')).status).toBe(409)
      expect(get).not.toHaveBeenCalled()
      expect(requests).toHaveLength(0)
    }
    const failed = setup({ collectionAuthorized: true, commitAccepted: false })
    expect((await post(failed.app, root + '/step/product')).status).toBe(409)
  })

  it('returns controlled provider 403/429 status and never archives denied category', async () => {
    for (const [status, expected] of [
      [403, 403], [429, 429], [503, 502],
    ] as const) {
      const { app, commitPage, get } = setup({
        providerStatus: status, collectionAuthorized: true,
      })
      expect((await post(app, root + '/step/product')).status).toBe(expected)
      expect(get).toHaveBeenCalledTimes(1)
      expect(commitPage).not.toHaveBeenCalled()
    }
  })

  it('revoke purges archive without reading provider secrets; status is always unverified', async () => {
    const { app, get, revoke, isAuthorized } = setup()
    const coverageResponse = await app.request(root + '/coverage/product')
    expect(coverageResponse.status).toBe(200)
    expect(await coverageResponse.json()).toMatchObject({
      authorized: false, state: 'not_started',
      complete: false, importedIntoCanonicalAnalytics: false,
    })
    const response = await app.request(root + '/consent', { method: 'DELETE' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ state: 'revoked', recordsPurged: true })
    expect(revoke).toHaveBeenCalledWith({
      workspaceId: 'ws_a', connectionId: 'conn_a', at: AT.toISOString(),
    })
    expect(isAuthorized).toHaveBeenCalledTimes(1)
    expect(get).not.toHaveBeenCalled()
  })
})

it('account-login archive reads keep explicit owner consent and the stored Basic auth', async () => {
  const refused = setup({ basic: true })
  expect((await post(refused.app, root + '/step/product')).status).toBe(403)
  expect(refused.get).not.toHaveBeenCalled()
  const allowed = setup({ basic: true, collectionAuthorized: true })
  const r = await allowed.app.request(root + '/reconcile/product')
  expect(r.status).toBe(200)
  expect(allowed.requests[0]?.authorization).toBe(`Basic ${Buffer.from('user:password').toString('base64')}`)
  expect(await r.text()).not.toContain('password')
})
