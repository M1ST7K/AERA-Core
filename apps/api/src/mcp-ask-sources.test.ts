import { describe, expect, it } from 'vitest'
import { MemoryWorkspaceApiKeyStore } from '@aera/db'
import { parseRestConfig } from '@aera/connector-rest'
import type { Connection } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { Hono } from 'hono'
import { WorkspaceApiKeyService } from './api-keys'
import type { Env } from './http'
import { registerMcpRoutes } from './mcp'
import type { AskMoyskladScopeReader } from './ask-aera-moysklad-scope'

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

function harness(scopeReader?: AskMoyskladScopeReader) {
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
    ...(scopeReader ? { moyskladScopeReader: scopeReader } : {}),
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
  const call = async (token: string, message = 'Какие товары продаются лучше всего?') => {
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
          arguments: { message, locale: 'ru' },
        },
      }),
    })
    const payload = await response.json() as {
      result?: { structuredContent?: {
        response?: { answer: string; sources: Array<{ id: string }> }
      } }
    }
    return { status: response.status, result: payload.result?.structuredContent?.response, raw: payload }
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

describe('MCP OAuth owner-only MoySklad grants', () => {
  const grant = {
    collections: ['customerorder', 'product'],
    approvedAt: '2026-11-06T10:00:00.000Z',
    expiresAt: '2026-12-01T10:00:00.000Z',
  }
  it('gives authorized OAuth owner the grant metadata, never a key-only caller', async () => {
    let reads = 0
    const reader = {
      grantSummary: async () => { reads += 1; return grant },
      coverage: async () => { throw new Error('No coverage requested') },
    } as unknown as AskMoyskladScopeReader
    const { call, keys, quotaConsumed } = harness(reader)
    const oauth = await call('test-oauth-token', 'МойСклад: какие разрешения я дал?')
    expect(oauth.status).toBe(200)
    expect(oauth.result?.answer).toContain('2 категорий')
    expect(oauth.result?.answer).toContain('customerorder, product')
    expect(reads).toBe(2)
    expect(quotaConsumed()).toBe(0)
    const key = await keys.create({
      workspaceId: workspace.id, name: 'Key', scopes: ['ask.read'], createdBy: 'owner',
    })
    const byKey = await call(key.secret, 'МойСклад: какие разрешения я дал?')
    expect(byKey.status).toBe(200)
    expect(byKey.result?.answer).toContain('только владелец')
    expect(byKey.result?.sources).toEqual([])
    expect(reads).toBe(2)
  })

  it('does not disclose grant metadata when OAuth owner membership is revoked during read', async () => {
    const membership = { ...grant }
    let calls = 0
    let disableOwner: (() => void) | null = null
    const reader = {
      grantSummary: async () => {
        calls += 1
        if (calls === 2) disableOwner?.()
        return membership
      },
      coverage: async () => { throw new Error('Unexpected') },
    } as unknown as AskMoyskladScopeReader
    const { call, memberships } = harness(reader)
    disableOwner = () => { memberships[0]!.status = 'inactive' }
    const response = await call('test-oauth-token', 'МойСклад: какие права я дал?')
    expect(response.status).toBe(200)
    expect(JSON.stringify(response.raw)).toContain('access-denied')
    expect(JSON.stringify(response.raw)).not.toContain('customerorder')
    expect(response.result).toBeUndefined()
  })
})
