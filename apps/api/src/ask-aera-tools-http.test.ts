import { AuthError, type AuthService } from '@aera/auth'
import { MVP_ENTITLEMENTS, type BillingReader, type SubscriptionAccessState, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from './app'
import { registerEffectiveEntitlementRoutes } from './effective-entitlements'

const AT = '2026-11-09T10:00:00.000Z'
const USER = 'reader'
const TOKEN = 'test-token'
const ws = (id: string): Workspace => ({
  id, name: 'Test', status: 'active', baseCurrency: 'RUB',
  timezone: 'Europe/Moscow', locale: 'ru-RU', isDemo: false,
  entitlements: MVP_ENTITLEMENTS, expectedBusinessSources: 1,
})
const billing: BillingReader = {
  getSubscriptionAccess: async (workspaceId: string): Promise<SubscriptionAccessState> => ({
    workspaceId, status: 'ACTIVE', currentPeriodEnd: '2026-12-01T00:00:00.000Z',
  }),
}
async function setup(role: 'owner' | 'member' = 'member') {
  const store = new MemoryTenantStore()
  const workspaceId = 'ws_tools'
  await store.createWorkspace(ws(workspaceId))
  await store.addMembership({
    workspaceId, userId: USER, role, status: 'active', joinedAt: AT,
  })
  const session = { id: 'session_start' }
  const auth = {
    registrationOpen: false,
    resolveAccess: async (token: string | undefined) => {
      if (token !== TOKEN) throw new AuthError('UNAUTHENTICATED')
      return { userId: USER, sessionId: session.id }
    },
    store: { getUser: async () => undefined },
  } as unknown as AuthService
  const app = createApp({
    runtime: { store } as unknown as IntegrationRuntime, auth,
    trackingSites: new Map(), corsOrigins: [], now: () => new Date(AT),
  })
  registerEffectiveEntitlementRoutes(app, {
    auth, store, billing, now: () => new Date(AT),
  })
  const request = (path: string, body?: object, withAuth = true) => app.request(
    `http://aera.test/v1/workspaces/${workspaceId}/ask-aera/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(withAuth ? { authorization: `Bearer ${TOKEN}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  )
  return { store, workspaceId, session, request }
}

describe('ADR-024 HTTP read-only ASK tools', () => {
  it('requires session and rejects unregistered tools', async () => {
    const f = await setup()
    expect((await f.request('capabilities', undefined, false)).status).toBe(401)
    expect((await f.request('capabilities')).status).toBe(200)
    expect((await f.request('tools', { tool: 'provider.write' })).status).toBe(400)
  })

  it('does not expose sources to analytics-only members', async () => {
    const f = await setup('member')
    const caps = await f.request('capabilities')
    expect((await caps.json()).tools.map((x: { id: string }) => x.id))
      .not.toContain('sources.status')
    expect((await f.request('tools', { tool: 'sources.status' })).status).toBe(403)
    const response = await f.request('tools', { tool: 'products.sales_coverage' })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const content = await response.json()
    expect(content).toMatchObject({
      state: 'unverified', sources: [], reason: 'SOURCE_ACCESS_NOT_GRANTED',
    })
    expect(content.hasMoysklad).toBeUndefined()
  })

  it('does not accept raw archive, URLs or arbitrary query arguments', async () => {
    const f = await setup('owner')
    for (const body of [
      { tool: 'sources.status', workspaceId: 'other' },
      { tool: 'moysklad.sales_preview' },
      { tool: '__proto__' },
      { tool: 'metrics.snapshot', url: 'https://untrusted.example' },
    ]) expect((await f.request('tools', body)).status).toBe(400)
  })

  it('refuses source result after role downgrade during the read', async () => {
    const f = await setup('owner')
    const original = f.store.forWorkspace.bind(f.store)
    const spy = vi.spyOn(f.store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      const list = repo.listConnections.bind(repo)
      repo.listConnections = async () => {
        await f.store.addMembership({
          workspaceId: f.workspaceId, userId: USER,
          role: 'member', status: 'active', joinedAt: AT,
        })
        return list()
      }
      return repo
    })
    try {
      const response = await f.request('tools', { tool: 'sources.status' })
      expect(response.status).toBe(403)
      expect(await response.text()).not.toContain('displayName')
    } finally { spy.mockRestore() }
  })

  it('refuses source result when session changes mid-read', async () => {
    const f = await setup('owner')
    const original = f.store.forWorkspace.bind(f.store)
    const spy = vi.spyOn(f.store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      const list = repo.listConnections.bind(repo)
      repo.listConnections = async () => {
        f.session.id = 'session_rotated'
        return list()
      }
      return repo
    })
    try {
      expect((await f.request('tools', { tool: 'sources.status' })).status).toBe(403)
    } finally { spy.mockRestore() }
  })
})
