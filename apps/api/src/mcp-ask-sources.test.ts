import { describe, expect, it } from 'vitest'
import { MemoryWorkspaceApiKeyStore } from '@aera/db'
import { parseRestConfig } from '@aera/connector-rest'
import type { Connection } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { Hono } from 'hono'
import { WorkspaceApiKeyService } from './api-keys'
import type { Env } from './http'
import { registerMcpRoutes } from './mcp'

const workspace = {
  id: 'ws_mcp_products', name: 'Private Test Workspace', status: 'active' as const,
  baseCurrency: 'RUB', timezone: 'Europe/Moscow', locale: 'ru', isDemo: false,
  entitlements: { maxBusinessConnections: 3, maxUsers: 5, maxLocations: 3,
    historyDays: 90, aiEnabled: true, advancedInsights: true, exportEnabled: true },
}
const config = parseRestConfig({
  baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
  template: 'moysklad', auth: { kind: 'bearer' },
  resources: [{ key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' }],
})
if (!config.ok) throw new Error('invalid fixture')
const moysklad = {
  id: 'conn_moysklad', workspaceId: workspace.id, providerKey: 'rest-api',
  displayName: 'MoySklad', config: config.value, health: { status: 'healthy' },
} as unknown as Connection

function harness() {
  const audits: unknown[] = []
  const memberships = [{
    userId: 'owner', workspaceId: workspace.id, role: 'owner' as const,
    status: 'active' as 'active' | 'inactive', joinedAt: '2026-11-01T00:00:00Z',
  }]
  const repo = {
    workspaceId: workspace.id, getWorkspace: async () => workspace,
    listConnections: async () => [moysklad],
    appendAudit: async (event: unknown) => { audits.push(event) },
  }
  const store = {
    forWorkspace: async (id: string) => {
      if (id !== workspace.id) throw new Error('wrong workspace')
      return repo
    },
    listMemberships: async (id: string) => id === 'owner' ? memberships : [],
  } as unknown as TenantStore
  const keys = new WorkspaceApiKeyService(new MemoryWorkspaceApiKeyStore())
  const app = new Hono<Env>().basePath('/v1')
  let quotaConsumed = 0
  registerMcpRoutes(app, {
    store, keys,
    oauth: {
      authenticate: async (token: string) => token === 'test-oauth-token'
        ? { kind: 'oauth' as const, id: 'grant_id', workspaceId: workspace.id,
            userId: 'owner', clientId: 'test_client', scopes: ['ask.read' as const] }
        : null,
      resourceMetadataUrl: 'https://aera-platform.ru/.well-known/oauth-protected-resource',
    },
    requireWriteAccess: async () => {},
    aiRequests: { consume: async () => {
      quotaConsumed += 1
      return { allowed: false, usage: { limit: 0, used: 0, remaining: 0, periodStart: '', periodEnd: '' } }
    } } as never,
  })
  const call = async (token: string) => {
    const response = await app.request('/v1/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'ask_aera',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 'ask',
        method: 'tools/call',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
          name: 'ask_aera',
          arguments: { message: 'Какие товары продаются лучше всего?', locale: 'ru' },
        },
      }),
    })
    const payload = await response.json() as {
      result?: { structuredContent?: {
        response?: { answer: string; sources: Array<{ id: string }> }
      } }
    }
    return { status: response.status, result: payload.result?.structuredContent?.response }
  }
  return { call, keys, memberships, audits, quotaConsumed: () => quotaConsumed }
}

describe('ASK MCP source visibility follows live actor membership', () => {
  it('shows healthy MoySklad for a currently authorized OAuth owner, not a fake top', async () => {
    const { call, quotaConsumed } = harness()
    const response = await call('test-oauth-token')
    expect(response.status).toBe(200)
    expect(response.result?.answer).toContain('МойСклад уже подключён')
    expect(response.result?.answer).not.toMatch(/топ-5 клиентов|938.?091/)
    expect(response.result?.sources).toEqual([expect.objectContaining({ id: 'conn_moysklad' })])
    expect(quotaConsumed()).toBe(0)
  })

  it('drops source disclosure when OAuth membership becomes inactive or disappears', async () => {
    const { call, memberships } = harness()
    memberships[0]!.status = 'inactive'
    const response = await call('test-oauth-token')
    expect(response.status).toBe(200)
    expect(response.result?.answer).not.toContain('МойСклад уже подключён')
    expect(response.result?.sources).toEqual([])
  })

  it('does not treat a workspace API key as an impersonated owner', async () => {
    const { call, keys } = harness()
    const key = await keys.create({
      workspaceId: workspace.id, name: 'API key', scopes: ['ask.read'],
      createdBy: 'owner',
    })
    const response = await call(key.secret)
    expect(response.status).toBe(200)
    expect(response.result?.answer).not.toContain('МойСклад уже подключён')
    expect(response.result?.sources).toEqual([])
  })
})
