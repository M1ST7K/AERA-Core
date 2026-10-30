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
  /** A client on an earlier revision: no Mcp-Method / Mcp-Name headers, optional version. */
  const legacy = (body: Record<string, unknown>, version?: string) =>
    app.request('/v1/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${created.secret}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(version ? { 'mcp-protocol-version': version } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    })
  /** Any JSON body, as a batch-capable client would send it. */
  const raw = (body: unknown, version?: string) =>
    app.request('/v1/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${created.secret}`,
        'content-type': 'application/json',
        ...(version ? { 'mcp-protocol-version': version } : {}),
      },
      body: JSON.stringify(body),
    })
  return { request, audits, legacy, raw, app }
}

describe('read-only MCP', () => {
  it('discovers the supported protocol without a session handshake', async () => {
    const { request } = await createHarness(['metrics.read'])
    const response = await request('server/discover', {})
    expect(response.status).toBe(200)
    const body = (await response.json()) as Json
    expect(body.result.resultType).toBe('complete')
    expect(body.result.supportedVersions).toEqual([
      '2026-07-28',
      '2025-11-25',
      '2025-06-18',
      '2025-03-26',
    ])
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
      details: { tool: 'get_funnel', scope: 'funnel.read', outcome: 'error' },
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

  it('serves clients on earlier revisions through the initialize handshake, statelessly', async () => {
    const { legacy } = await createHarness(['metrics.read', 'funnel.read'])
    const init = await legacy({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'client', version: '1' },
      },
    })
    expect(init.status).toBe(200)
    expect(init.headers.get('mcp-session-id')).toBeNull()
    const body = (await init.json()) as Json
    expect(body.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'aera' },
    })
    expect(JSON.stringify(body)).not.toMatch(/gigachat|cloud\.ru/i)

    const unknown = (await (
      await legacy({ id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
    ).json()) as Json
    expect(unknown.result.protocolVersion).toBe('2025-11-25')

    expect((await legacy({ method: 'notifications/initialized' }, '2025-06-18')).status).toBe(202)
    expect(
      ((await (await legacy({ id: 3, method: 'ping' }, '2025-06-18')).json()) as Json).result,
    ).toEqual({})

    const tools = (await (
      await legacy({ id: 4, method: 'tools/list' }, '2025-11-25')
    ).json()) as Json
    expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'get_metrics',
      'get_funnel',
    ])
    // No version header means the oldest streamable revision, still served.
    const call = await legacy({
      id: 5,
      method: 'tools/call',
      params: { name: 'get_funnel', arguments: {} },
    })
    expect(call.status).toBe(200)
    expect(((await call.json()) as Json).result.content[0].type).toBe('text')
  })

  it('answers a JSON-RPC batch from a 2025-03-26 client, and only from one', async () => {
    const { raw } = await createHarness(['metrics.read', 'funnel.read'])
    const batch = [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'nope' },
    ]
    for (const version of [undefined, '2025-03-26']) {
      const res = await raw(batch, version)
      expect(res.status).toBe(200)
      const body = (await res.json()) as Json[]
      // The notification gets no answer; every request gets its own.
      expect(body.map((item) => item.id)).toEqual([1, 2, 3])
      expect(body[0].result).toEqual({})
      expect(body[1].result.tools).toHaveLength(2)
      expect(body[2].error.code).toBe(-32601)
    }
    expect((await raw([{ jsonrpc: '2.0', method: 'notifications/initialized' }])).status).toBe(202)
    const init = (await (
      await raw([{ jsonrpc: '2.0', id: 9, method: 'initialize', params: {} }])
    ).json()) as Json[]
    expect(init[0].error.code).toBe(-32600)
    for (const version of ['2025-06-18', '2025-11-25', '2026-07-28']) {
      const res = await raw(batch, version)
      expect(res.status).toBe(400)
      expect(((await res.json()) as Json).error.code).toBe(-32600)
    }
    expect((await raw([])).status).toBe(400)
    expect((await raw(Array.from({ length: 21 }, () => batch[1]))).status).toBe(400)
  })

  it('still rejects unknown revisions and keeps the strict headers on the current one', async () => {
    const { request, legacy, app } = await createHarness(['metrics.read'])
    const old = await legacy({ id: 1, method: 'tools/list' }, '2024-11-05')
    expect(old.status).toBe(400)
    expect(((await old.json()) as Json).error.code).toBe(-32020)
    const missingName = await request('tools/call', {
      params: { name: 'get_metrics', arguments: {} },
    })
    expect(missingName.status).toBe(400)
    expect((await app.request('/v1/mcp', { method: 'GET' })).status).toBe(405)
  })
})
