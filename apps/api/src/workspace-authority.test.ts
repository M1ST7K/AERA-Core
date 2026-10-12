import type { AuthService } from '@aera/auth'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it } from 'vitest'
import { createApp } from './app'

const NOW = '2026-10-11T09:00:00.000Z'

function workspace(id: string, status: Workspace['status'] = 'active'): Workspace {
  return {
    id,
    name: id,
    status,
    baseCurrency: 'RUB',
    timezone: 'Europe/Amsterdam',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
}

function authorityApp(store: MemoryTenantStore, userId = 'user_1') {
  const auth = {
    registrationOpen: false,
    resolveAccess: async () => ({ userId, sessionId: 'session_1' }),
    store: {
      getUser: async (id: string) =>
        id === userId
          ? {
              id,
              email: 'member@example.com',
              displayName: 'Member',
              status: 'ACTIVE',
              emailVerifiedAt: NOW,
              createdAt: NOW,
              updatedAt: NOW,
            }
          : undefined,
    },
  } as unknown as AuthService

  const runtime = { store } as unknown as IntegrationRuntime
  return createApp({
    runtime,
    auth,
    trackingSites: new Map(),
    corsOrigins: [],
    now: () => new Date(NOW),
  })
}

const request = (app: ReturnType<typeof createApp>, path: string) =>
  app.request(`http://aera.test/v1${path}`, {
    headers: { authorization: 'Bearer authority-test' },
  })

describe('workspace authority boundary', () => {
  it('returns the server-selected active workspace and effective permissions from bootstrap', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_later'))
    await store.createWorkspace(workspace('ws_first'))
    await store.addMembership({
      workspaceId: 'ws_later',
      userId: 'user_1',
      role: 'admin',
      status: 'active',
      joinedAt: '2026-10-11T08:00:00.000Z',
    })
    await store.addMembership({
      workspaceId: 'ws_first',
      userId: 'user_1',
      role: 'member',
      status: 'active',
      joinedAt: '2026-10-10T08:00:00.000Z',
    })

    const response = await request(authorityApp(store), '/bootstrap')
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      state: string
      organization: { id: string; role: string; permissions: string[] }
      membership: { workspaceId: string; role: string; permissions: string[] }
    }
    expect(body.state).toBe('WORKSPACE_READY')
    expect(body.organization.id).toBe('ws_first')
    expect(body.membership.workspaceId).toBe('ws_first')
    expect(body.membership.role).toBe('member')
    expect(body.membership.permissions).toContain('analytics.read')
    expect(body.membership.permissions).not.toContain('integrations.manage')
  })

  it('keeps workspace projections isolated between authenticated accounts', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_alpha'))
    await store.createWorkspace(workspace('ws_beta'))
    await store.addMembership({
      workspaceId: 'ws_alpha',
      userId: 'user_alpha',
      role: 'owner',
      status: 'active',
      joinedAt: '2026-10-10T08:00:00.000Z',
    })
    await store.addMembership({
      workspaceId: 'ws_beta',
      userId: 'user_beta',
      role: 'owner',
      status: 'active',
      joinedAt: '2026-10-10T08:00:00.000Z',
    })

    const alphaApp = authorityApp(store, 'user_alpha')
    const betaApp = authorityApp(store, 'user_beta')

    const alphaMe = await request(alphaApp, '/me')
    const betaMe = await request(betaApp, '/me')
    expect(alphaMe.status).toBe(200)
    expect(betaMe.status).toBe(200)
    expect(((await alphaMe.json()) as { workspaces: { id: string }[] }).workspaces.map(({ id }) => id)).toEqual([
      'ws_alpha',
    ])
    expect(((await betaMe.json()) as { workspaces: { id: string }[] }).workspaces.map(({ id }) => id)).toEqual([
      'ws_beta',
    ])

    const alphaBootstrap = await request(alphaApp, '/bootstrap')
    const betaBootstrap = await request(betaApp, '/bootstrap')
    expect(alphaBootstrap.status).toBe(200)
    expect(betaBootstrap.status).toBe(200)
    expect(((await alphaBootstrap.json()) as { organization: { id: string } }).organization.id).toBe(
      'ws_alpha',
    )
    expect(((await betaBootstrap.json()) as { organization: { id: string } }).organization.id).toBe(
      'ws_beta',
    )

    const alphaForeign = await request(alphaApp, '/bootstrap?workspaceId=ws_beta')
    const betaForeign = await request(betaApp, '/bootstrap?workspaceId=ws_alpha')
    expect(alphaForeign.status).toBe(404)
    expect(betaForeign.status).toBe(404)
  })

  it('rejects an explicitly requested workspace that is not live authority for the user', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_active'))
    await store.createWorkspace(workspace('ws_foreign'))
    await store.addMembership({
      workspaceId: 'ws_active',
      userId: 'user_1',
      role: 'member',
      status: 'active',
    })

    const response = await request(authorityApp(store), '/bootstrap?workspaceId=ws_foreign')
    expect(response.status).toBe(404)
    expect((await response.json()).error.code).toBe('WORKSPACE_NOT_FOUND')
  })

  it('fails closed for a suspended membership before tenant data is read', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_suspended_member'))
    await store.addMembership({
      workspaceId: 'ws_suspended_member',
      userId: 'user_1',
      role: 'admin',
      status: 'suspended',
    })

    const response = await request(
      authorityApp(store),
      '/workspaces/ws_suspended_member/connections',
    )
    expect(response.status).toBe(404)
    expect((await response.json()).error.code).toBe('WORKSPACE_NOT_FOUND')
  })

  it('fails closed for a suspended workspace even with an active owner membership', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_suspended', 'suspended'))
    await store.addMembership({
      workspaceId: 'ws_suspended',
      userId: 'user_1',
      role: 'owner',
      status: 'active',
    })

    const response = await request(authorityApp(store), '/workspaces/ws_suspended/connections')
    expect(response.status).toBe(404)
    expect((await response.json()).error.code).toBe('WORKSPACE_NOT_FOUND')
  })

  it('denies integration management/read permission to a member instead of inferring access from rank', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_member'))
    await store.addMembership({
      workspaceId: 'ws_member',
      userId: 'user_1',
      role: 'member',
      status: 'active',
    })

    const response = await request(authorityApp(store), '/workspaces/ws_member/connections')
    expect(response.status).toBe(403)
    expect((await response.json()).error.code).toBe('PERMISSION_DENIED')
  })
})
