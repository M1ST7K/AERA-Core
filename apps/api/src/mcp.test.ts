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
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        ...body,
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
          ...(body.params && typeof body.params === 'object' && !Array.isArray(body.params)
            ? body.params
            : {}),
        },
      }),
    })
  return { request, audits, app, secret: created.secret }
}

describe('read-only MCP', () => {
  it('requires modern request metadata and rejects absent capabilities', async () => {
    const { request } = await createHarness(['metrics.read'])
    const noMeta = await request('tools/list', { params: { _meta: {} } })
    expect(noMeta.status).toBe(400)
    expect(((await noMeta.json()) as Json).error.code).toBe(-32600)

    const noCapabilities = await request('tools/list', {
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
    })
    expect(noCapabilities.status).toBe(400)
    expect(((await noCapabilities.json()) as Json).error.code).toBe(-32600)
  })

  it('advertises per-tool OAuth read scopes in the discovery schema', async () => {
    const { request } = await createHarness(['metrics.read', 'funnel.read'])
    const response = await request('tools/list', {})
    expect(response.status).toBe(200)
    const result = (await response.json()) as Json
    expect(result.result.tools.map((tool: Json) => [tool.name, tool.securitySchemes])).toEqual([
      ['get_metrics', [{ type: 'oauth2', scopes: ['metrics.read'] }]],
      ['get_funnel', [{ type: 'oauth2', scopes: ['funnel.read'] }]],
    ])
    // OpenAI SDK examples consume the per-tool OAuth policy from _meta.
    expect(result.result.tools.map((tool: Json) => tool._meta.securitySchemes)).toEqual([
      [{ type: 'oauth2', scopes: ['metrics.read'] }],
      [{ type: 'oauth2', scopes: ['funnel.read'] }],
    ])
  })

  it('does not expose internal service failure details to an MCP client', async () => {
    const sensitive = 'SECRET_DATABASE_CONNECTION_STRING'
    const { request } = await createHarness(['ask.read'], {
      aiRequests: { consume: async () => undefined },
      requireWriteAccess: async () => {
        throw new Error(sensitive)
      },
    })
    const response = await request(
      'tools/call',
      { params: { name: 'ask_aera', arguments: { message: 'What changed?' } } },
      { 'mcp-name': 'ask_aera' },
    )
    expect(response.status).toBe(500)
    const body = (await response.json()) as Json
    expect(body.error.message).toBe('Internal error')
    expect(JSON.stringify(body)).not.toContain(sensitive)
  })

  it('accepts matching protocol metadata and rejects a different body protocol version', async () => {
    const { request } = await createHarness(['metrics.read'])
    const params = {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    }
    const matched = await request('tools/list', { params })
    expect(matched.status).toBe(200)
    const mismatch = await request('tools/list', {
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2025-03-26',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    })
    expect(mismatch.status).toBe(400)
    expect(((await mismatch.json()) as Json).error.code).toBe(-32022)
  })

  it('enforces advertised tool argument schemas before calling workspace data', async () => {
    const { request } = await createHarness(['metrics.read', 'funnel.read'])
    const cases = [
      ['get_metrics', { days: '30' }],
      ['get_metrics', { days: 7, unexpected: true }],
      ['get_metrics', []],
      ['get_funnel', { workspaceId: 'another-workspace' }],
    ] as const
    for (const [name, argumentsValue] of cases) {
      const response = await request(
        'tools/call',
        {
          params: { name, arguments: argumentsValue },
        },
        { 'mcp-name': name },
      )
      expect(response.status).toBe(400)
      expect(((await response.json()) as Json).error.code).toBe(-32602)
    }
  })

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

describe('Legacy MCP client compatibility (same authenticated endpoint)', () => {
  it('accepts 2025 initialize and returns standard legacy tool results', async () => {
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
    expect(((await initialized.json()) as Json).result).toMatchObject({
      protocolVersion: '2025-11-25',
      capabilities: { tools: { listChanged: false } },
    })
    const listed = await post('tools/list', {}, '2025-11-25')
    expect(listed.status).toBe(200)
    const body = (await listed.json()) as Json
    expect(body.result.resultType).toBeUndefined()
    expect(body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['get_metrics'])
    const blocked = await post('tools/call', { name: 'get_funnel', arguments: {} }, '2025-11-25')
    expect(blocked.status).toBe(403)
    const ping = await post('ping', {}, '2025-06-18')
    expect(((await ping.json()) as Json).result).toEqual({})
    const unsupported = await post('initialize', { protocolVersion: '2023-01-01' })
    expect(unsupported.status).toBe(400)
    const downgraded = await post('tools/list', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
    })
    expect(downgraded.status).toBe(400)
  })

  it('does not permit a legacy handshake without authentication', async () => {
    const { app } = await createHarness(['metrics.read'])
    const response = await app.request('/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      }),
    })
    expect(response.status).toBe(401)
  })
})

describe('MCP for CRM agents (amoCRM Amma, Bitrix24)', () => {
  it('answers GET and DELETE with 405, as streamable HTTP requires', async () => {
    const { app, secret } = await createHarness(['metrics.read'])
    for (const method of ['GET', 'DELETE']) {
      const response = await app.request('/v1/mcp', {
        method,
        headers: { authorization: `Bearer ${secret}` },
      })
      expect(response.status).toBe(405)
      expect(response.headers.get('allow')).toBe('POST')
    }
  })

  it('runs the legacy initialize handshake an agent platform sends', async () => {
    const { app, secret } = await createHarness(['metrics.read'])
    const response = await app.request('/v1/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'amma', version: '1' },
        },
      }),
    })
    expect(response.status).toBe(200)
    expect(((await response.json()) as Json).result.protocolVersion).toBe('2025-06-18')
  })

  it('takes the workspace from the key only; amoCRM context headers never change it or reach the audit', async () => {
    const audits: unknown[] = []
    const { request } = await createHarness(['metrics.read'], { audits })
    const context = 'client Иван Петров +79990001122'
    const response = await request(
      'tools/list',
      {},
      {
        'x-account-id': '999',
        'x-user-id': '42',
        'x-context': encodeURIComponent(context),
        'x-workspace-id': 'w2',
      },
    )
    expect(response.status).toBe(200)
    const unauthenticated = await request(
      'tools/list',
      {},
      { authorization: 'Bearer ', 'x-account-id': '999' },
    )
    expect(unauthenticated.status).toBe(401)
    expect(JSON.stringify(audits)).not.toContain('Петров')
    expect(JSON.stringify(audits)).not.toContain('999')
  })
})
