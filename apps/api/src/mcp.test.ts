import { describe, expect, it } from 'vitest'
import { MemoryWorkspaceApiKeyStore } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { Hono } from 'hono'
import { WorkspaceApiKeyService } from './api-keys'
import { HttpError, type Env } from './http'
import { registerMcpRoutes } from './mcp'

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const workspace = {
  id: 'w1',
  name: 'Workspace',
  status: 'active' as const,
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru',
  isDemo: false,
  entitlements: {
    maxBusinessConnections: 3,
    maxUsers: 5,
    maxLocations: 3,
    historyDays: 90,
    aiEnabled: true,
    advancedInsights: true,
    exportEnabled: true,
  },
}

function fakeStore(audits: unknown[] = []): TenantStore {
  const repo = {
    workspaceId: workspace.id,
    getWorkspace: async () => workspace,
    listConnections: async () => [],
    listRecords: async () => [],
    listLinkRules: async () => [],
    listPaymentDecisions: async () => [],
    listDataQualityIssues: async () => [],
    getAuthority: async () => undefined,
    appendAudit: async (event: unknown) => {
      audits.push(event)
    },
  }
  return {
    forWorkspace: async (workspaceId: string) => {
      if (workspaceId !== workspace.id) throw new Error('wrong workspace')
      return repo
    },
  } as unknown as TenantStore
}

type Scope = 'metrics.read' | 'funnel.read' | 'signals.read' | 'ask.read'

async function createHarness(
  scopes: Scope[],
  options: {
    audits?: unknown[]
    aiRequests?: { consume: () => Promise<unknown> }
    requireWriteAccess?: (workspaceId: string) => Promise<void>
  } = {},
) {
  const keys = new WorkspaceApiKeyService(new MemoryWorkspaceApiKeyStore())
  const created = await keys.create({ workspaceId: 'w1', name: 'test', scopes, createdBy: 'u1' })
  const app = new Hono<Env>().basePath('/v1')
  const audits = options.audits ?? []
  registerMcpRoutes(app, {
    store: fakeStore(audits),
    keys,
    ...(options.aiRequests ? { aiRequests: options.aiRequests as never } : {}),
    ...(options.requireWriteAccess
      ? { requireWriteAccess: options.requireWriteAccess }
      : options.aiRequests
        ? { requireWriteAccess: async () => {} }
        : {}),
  })
  const request = (
    method: string,
    body: Record<string, unknown>,
    extra: Record<string, string> = {},
  ) =>
    app.request('/v1/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${created.secret}`,
        'content-type': 'application/json',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...extra,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...body }),
    })
  return { request, audits, app, secret: created.secret }
}

describe('read-only MCP', () => {
  it('discovers the supported protocol without a session handshake', async () => {
    const { request } = await createHarness(['metrics.read'])
    const response = await request('server/discover', {})
    expect(response.status).toBe(200)
    const body = (await response.json()) as Json
    expect(body.result.resultType).toBe('complete')
    expect(body.result.supportedVersions).toEqual(['2026-07-28', '2025-11-25', '2025-06-18'])
    expect(body.result.capabilities).toEqual({ tools: {} })
  })

  it('lists only tools covered by the key scopes', async () => {
    const { request } = await createHarness(['metrics.read', 'funnel.read'])
    const response = await request('tools/list', {})
    expect(response.status).toBe(200)
    const body = (await response.json()) as Json
    expect(body.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'get_metrics',
      'get_funnel',
    ])
  })

  it('rejects unexpected tool arguments instead of silently accepting extra fields', async () => {
    const { request } = await createHarness(['metrics.read'])
    const bad = await request('tools/call', {
      params: { name: 'get_metrics', arguments: { days: 30, unexpected: 'private' } },
    }, { 'mcp-name': 'get_metrics' })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as Json).error.message).toBe('UNKNOWN_ARGUMENT')
  })

  it('fails closed on protocol or method-header mismatch', async () => {
    const { request } = await createHarness(['metrics.read'])
    const mismatch = await request('tools/list', {}, { 'mcp-method': 'server/discover' })
    expect(mismatch.status).toBe(400)
    const body = (await mismatch.json()) as Json
    expect(body.error.code).toBe(-32600)
  })

  it('audits a valid key that attempts a tool outside its scopes', async () => {
    const audits: unknown[] = []
    const { request } = await createHarness(['metrics.read'], { audits })
    const response = await request(
      'tools/call',
      { params: { name: 'get_funnel', arguments: {} } },
      { 'mcp-name': 'get_funnel' },
    )
    expect(response.status).toBe(403)
    const body = (await response.json()) as Json
    expect(body.error.code).toBe(-32004)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      action: 'api_key.mcp_call',
      details: {
        tool: 'get_funnel',
        scope: 'funnel.read',
        outcome: 'error',
        piiEmail: 'hidden',
        piiPhone: 'hidden',
      },
    })
  })

  it('marks Ask AERA quota outcomes as MCP tool errors', async () => {
    const { request, audits } = await createHarness(['ask.read'], {
      aiRequests: {
        consume: async () => ({
          allowed: false,
          usage: { used: 10, limit: 10, remaining: 0, resetAt: '2026-11-01T00:00:00.000Z' },
        }),
      },
    })
    const response = await request(
      'tools/call',
      {
        params: {
          name: 'ask_aera',
          arguments: { message: 'Как изменилась выручка?', locale: 'ru' },
        },
      },
      { 'mcp-name': 'ask_aera' },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as Json
    expect(body.result.isError).toBe(true)
    expect(body.result.structuredContent.state).toBe('limit')
    expect(audits.at(-1)).toMatchObject({
      details: { tool: 'ask_aera', scope: 'ask.read', outcome: 'error' },
    })
  })

  it('denies Ask AERA before quota consumption when product access is read-only', async () => {
    let consumed = 0
    const { request, audits } = await createHarness(['ask.read', 'metrics.read'], {
      aiRequests: {
        consume: async () => {
          consumed += 1
          return {
            allowed: true,
            usage: { used: 1, limit: 10, remaining: 9, resetAt: '2026-11-01T00:00:00.000Z' },
          }
        },
      },
      requireWriteAccess: async () => {
        throw new HttpError(403, 'PRODUCT_ACCESS_READ_ONLY', 'errors.productAccessReadOnly')
      },
    })
    const listed = await request('tools/list', {})
    expect(listed.status).toBe(200)
    const listedBody = (await listed.json()) as Json
    expect(listedBody.result.tools.map((tool: { name: string }) => tool.name)).toContain(
      'get_metrics',
    )

    const response = await request(
      'tools/call',
      { params: { name: 'ask_aera', arguments: { message: 'Что изменилось?', locale: 'ru' } } },
      { 'mcp-name': 'ask_aera' },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as Json
    expect(body.result.isError).toBe(true)
    expect(body.result.structuredContent).toEqual({
      state: 'access-denied',
      code: 'PRODUCT_ACCESS_READ_ONLY',
    })
    expect(consumed).toBe(0)
    expect(audits.at(-1)).toMatchObject({
      details: { tool: 'ask_aera', scope: 'ask.read', outcome: 'error' },
    })
  })
})

describe('2025 MCP clients (same authenticated endpoint)', () => {
  it('initializes over JSON/HTTP without the new routing headers, then lists scoped tools', async () => {
    const { app, secret } = await createHarness(['metrics.read'])
    const post = (method: string, params: Record<string, unknown> = {}, version?: string) =>
      app.request('/v1/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json',
          ...(version ? { 'mcp-protocol-version': version } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
    const initialized = await post('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'Claude test client', version: '1.0' },
    })
    expect(initialized.status).toBe(200)
    expect((await initialized.json() as Json).result).toMatchObject({
      protocolVersion: '2025-11-25',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'aera-core' },
    })
    const list = await post('tools/list', {}, '2025-11-25')
    expect(list.status).toBe(200)
    const result = (await list.json() as Json).result
    expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual(['get_metrics'])
    expect(result.resultType).toBeUndefined()
    const denied = await post('tools/call', { name: 'get_funnel', arguments: {} }, '2025-11-25')
    expect(denied.status).toBe(403)
    expect((await denied.json() as Json).error.code).toBe(-32004)
    const ping = await post('ping', {}, '2025-06-18')
    expect(ping.status).toBe(200)
    expect((await ping.json() as Json).result).toEqual({})
  })

  it('does not allow an unauthenticated legacy handshake', async () => {
    const { app } = await createHarness(['metrics.read'])
    const response = await app.request('/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    })
    expect(response.status).toBe(401)
  })
})
