import type { EgressPolicy, RestTransport } from '@aera/connector-rest'
import { parseRestConfig } from '@aera/connector-rest'
import type { Connection, WorkspacePermission } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { HttpError, type Env } from './http'
import { MOYSKLAD_READ_COLLECTIONS, moyskladCollection, moyskladPositionsPath } from './moysklad-read'
import { registerSourceRoutes } from './sources'

const TOKEN = 'private-vault-token'
const ID = '12345678-1234-1234-1234-123456789abc'
const base = 'https://api.moysklad.ru/api/remap/1.2'

function sourceFor(template = 'moysklad', basic = false) {
  const parsed = parseRestConfig({
    baseUrl: base,
    auth: { kind: basic ? 'basic' : 'bearer' },
    template,
    staticHeaders: { Accept: 'application/json;charset=utf-8' },
    resources: [{ key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' }],
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  return {
    id: 'conn_moy',
    workspaceId: 'ws_a',
    providerKey: 'rest-api',
    health: { status: 'connected' },
    config: parsed.value,
  } as unknown as Connection
}

function setup(
  collectionResponse: 'ok' | 'denied' = 'ok',
  connection = sourceFor(),
) {
  const permissions: WorkspacePermission[] = []
  const vaultGet = vi.fn(async () => (connection.config?.['auth'] as { kind?: string })?.kind === 'basic' ? { username: 'user', password: 'password' } : { token: TOKEN })
  const requests: Array<{ path: string; authorization: string | undefined }> = []
  const transport: RestTransport = async (request) => {
    requests.push({
      path: request.url.pathname,
      authorization: request.headers?.['authorization'],
    })
    if (collectionResponse === 'denied')
      return { status: 403, headers: {}, body: null, bytes: 0, durationMs: 1 }
    return {
      status: 200,
      headers: {},
      body: request.url.pathname.endsWith('/context/employee')
        ? { email: 'not-in-response@example.com', phone: '+700000000000',
            permissions: { customerOrder: { view: 'ALL', update: 'ALL' },
              stock: { view: 'NONE' } } }
        : {
            meta: { size: 1 },
            rows: [{ id: 'doc-1', name: 'Approved test', amount: 100 }],
          },
      bytes: 100,
      durationMs: 1,
    }
  }
  const repo = { workspaceId: 'ws_a', getConnection: async () => connection } as WorkspaceRepository
  const app = new Hono<Env>()
  app.onError((error, context) =>
    error instanceof HttpError
      ? context.json({ error: error.code }, error.status)
      : context.json({ error: 'INTERNAL' }, 500),
  )
  registerSourceRoutes(app, {
    runtime: { vault: { get: vaultGet } } as unknown as IntegrationRuntime,
    restEgress: { allowlist: ['api.moysklad.ru'] } as EgressPolicy,
    restTransport: transport,
    now: () => new Date('2026-11-06T12:00:00Z'),
    access: async (_ctx, permission = 'workspace.read') => {
      permissions.push(permission)
      return { repo, role: 'owner' }
    },
  })
  return { app, vaultGet, requests, permissions }
}

describe('MoySklad on-demand read catalogue', () => {
  it('allows only fixed collection names and document positions UUIDs', () => {
    expect(Object.keys(MOYSKLAD_READ_COLLECTIONS).length).toBeGreaterThan(30)
    expect(moyskladCollection('paymentout')?.group).toBe('finance')
    expect(moyskladCollection('stock')?.path).toBe('/report/stock/all')
    expect(moyskladCollection('commissionreportout')?.group).toBe('document')
    expect(moyskladCollection('prepaymentreturn')?.group).toBe('finance')
    expect(moyskladCollection('retailstore')?.path).toBe('/entity/retailstore')
    expect(moyskladPositionsPath('internalorder', ID)).toContain('/positions')
    expect(moyskladPositionsPath('prepayment', ID)).toBeNull()
    expect(moyskladCollection('../admin')).toBeNull()
    expect(moyskladPositionsPath('customerorder', ID)).toBe(
      `/entity/customerorder/${ID}/positions`,
    )
    expect(moyskladPositionsPath('paymentin', ID)).toBeNull()
    expect(moyskladPositionsPath('customerorder', '../../api')).toBeNull()
  })

  it('reads an existing connected token from the vault only and never writes to MoySklad', async () => {
    const { app, requests, vaultGet, permissions } = setup()
    const response = await app.request(
      '/workspaces/ws_a/connections/conn_moy/moysklad/read/purchaseorder?limit=10&offset=20',
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const body = (await response.json()) as {
      rows: Array<{ id: string }>
      nextOffset: number | null
      importedIntoCanonicalAnalytics: boolean
    }
    expect(body.rows.map((row) => row.id)).toEqual(['doc-1'])
    expect(body.nextOffset).toBeNull()
    expect(body.importedIntoCanonicalAnalytics).toBe(false)
    expect(requests).toEqual([
      { path: '/api/remap/1.2/entity/purchaseorder', authorization: `Bearer ${TOKEN}` },
    ])
    expect(vaultGet).toHaveBeenCalledTimes(1)
    expect(permissions).toEqual(['integrations.manage'])
    expect(JSON.stringify(body)).not.toContain(TOKEN)
  })

  it('projects provider /context/employee rights without leaking raw actor PII or writes', async () => {
    const { app, permissions, vaultGet, requests } = setup()
    const response = await app.request(
      '/workspaces/ws_a/connections/conn_moy/moysklad/permissions',
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const payload = await response.json() as Record<string, unknown>
    expect(payload).toMatchObject({
      source: 'provider_employee_context', mode: 'read_permission_hints',
      importedIntoCanonicalAnalytics: false, complete: false,
    })
    const rows = payload.collections as Array<{collection:string,status:string,providerGetVerified:boolean}>
    expect(rows.find((row) => row.collection === 'customerorder')).toMatchObject({
      status: 'all', providerGetVerified: false,
    })
    expect(rows.find((row) => row.collection === 'stock')?.status).toBe('denied')
    expect(JSON.stringify(payload)).not.toMatch(/not-in-response|700000000000|update|Bearer|token/)
    expect(permissions).toEqual(['integrations.manage'])
    expect(vaultGet).toHaveBeenCalledTimes(1)
    expect(requests).toEqual([{
      path: '/api/remap/1.2/context/employee',
      authorization: 'Bearer ' + TOKEN,
    }])
  })

  it('probes live source metadata without leaking customer rows or faking imported coverage', async () => {
    const { app, requests, permissions } = setup()
    const response = await app.request(
      '/workspaces/ws_a/connections/conn_moy/moysklad/coverage/customerorder',
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const body = await response.json() as Record<string, unknown>
    expect(body).toMatchObject({
      collection: 'customerorder',
      state: 'available',
      reportedTotal: 1,
      storedCount: null,
      coveragePercent: null,
      complete: false,
      source: 'live_provider_probe',
      importedIntoCanonicalAnalytics: false,
    })
    expect(body).not.toHaveProperty('rows')
    expect(JSON.stringify(body)).not.toContain('Approved test')
    expect(requests).toHaveLength(1)
    expect(permissions).toEqual(['integrations.manage'])
  })

  it('treats provider 403 as unknown coverage, not empty or complete', async () => {
    const { app } = setup('denied')
    const response = await app.request(
      '/workspaces/ws_a/connections/conn_moy/moysklad/coverage/stock',
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      state: 'permission_denied',
      reportedTotal: null,
      storedCount: null,
      coveragePercent: null,
      complete: false,
    })
  })

  it('offers the list without reading a secret and reports missing provider permissions', async () => {
    const { app, requests, vaultGet } = setup('denied')
    const inventory = await app.request(
      '/workspaces/ws_a/connections/conn_moy/moysklad/collections',
    )
    expect(inventory.status).toBe(200)
    expect(vaultGet).not.toHaveBeenCalled()
    const response = await app.request(
      '/workspaces/ws_a/connections/conn_moy/moysklad/read/stock',
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      state: 'permission_denied',
      collection: 'stock',
      reportedTotal: null,
      importedIntoCanonicalAnalytics: false,
    })
    expect(requests).toHaveLength(1)
  })

  it('rejects arbitrary resource path and unrelated provider before accessing credentials', async () => {
    const invalid = setup()
    const rejected = await invalid.app.request(
      '/workspaces/ws_a/connections/conn_moy/moysklad/read/arbitrary',
    )
    expect(rejected.status).toBe(404)
    expect(invalid.vaultGet).not.toHaveBeenCalled()

    const unrelated = setup('ok', sourceFor('retailcrm'))
    const response = await unrelated.app.request(
      '/workspaces/ws_a/connections/conn_moy/moysklad/collections',
    )
    expect(response.status).toBe(404)
    expect(unrelated.vaultGet).not.toHaveBeenCalled()
  })
})

it('reads metadata for automatic account-login sources using their original vault auth', async () => {
  const f = setup('ok', sourceFor('moysklad', true))
  const r = await f.app.request('/workspaces/ws_a/connections/conn_moy/moysklad/permissions')
  expect(r.status).toBe(200)
  expect(f.requests[0]?.authorization).toBe(`Basic ${Buffer.from('user:password').toString('base64')}`)
  expect(await r.text()).not.toContain('password')
})
