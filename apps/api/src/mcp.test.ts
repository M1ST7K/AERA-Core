import { describe, expect, it } from 'vitest'
import { MemoryWorkspaceApiKeyStore } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { Hono } from 'hono'
import { WorkspaceApiKeyService } from './api-keys'
import type { Env } from './http'
import { registerMcpRoutes } from './mcp'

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

async function createHarness(scopes: Array<'metrics.read' | 'funnel.read' | 'signals.read' | 'ask.read'>) {
  const keys = new WorkspaceApiKeyService(new MemoryWorkspaceApiKeyStore())
  const created = await keys.create({ workspaceId: 'w1', name: 'test', scopes, createdBy: 'u1' })
  const app = new Hono<Env>().basePath('/v1')
  registerMcpRoutes(app, { store: fakeStore(), keys })
  const request = (method: string, body: Record<string, unknown>, extra: Record<string, string> = {}) =>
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
  return { request }
}

describe('read-only MCP', () => {
  it('discovers the supported protocol without a session handshake', async () => {
    const { request } = await createHarness(['metrics.read'])
    const response = await request('server/discover', {})
    expect(response.status).toBe(200)
    const body = (await response.json()) as any
    expect(body.result.resultType).toBe('complete')
    expect(body.result.supportedVersions).toEqual(['2026-07-28'])
    expect(body.result.capabilities).toEqual({ tools: {} })
  })

  it('lists only tools covered by the key scopes', async () => {
    const { request } = await createHarness(['metrics.read', 'funnel.read'])
    const response = await request('tools/list', {})
    expect(response.status).toBe(200)
    const body = (await response.json()) as any
    expect(body.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'get_metrics',
      'get_funnel',
    ])
  })

  it('fails closed on protocol or method-header mismatch', async () => {
    const { request } = await createHarness(['metrics.read'])
    const mismatch = await request('tools/list', {}, { 'mcp-method': 'server/discover' })
    expect(mismatch.status).toBe(400)
    const body = (await mismatch.json()) as any
    expect(body.error.code).toBe(-32600)
  })
})