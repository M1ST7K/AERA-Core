import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

describe('entitlements HTTP', () => {
  it('returns the same server-owned entitlement snapshot through bootstrap and /me/entitlements', async () => {
    const boot = await bootstrapDemoApi({
      now: () => new Date('2026-09-29T12:00:00.000Z'),
      corsOrigins: [],
    })

    const login = await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    expect(login.status).toBe(200)
    const session = (await login.json()) as { accessToken: string }

    const headers = { authorization: `Bearer ${session.accessToken}` }
    const bootstrap = await boot.app.request('/v1/bootstrap', { headers })
    expect(bootstrap.status).toBe(200)
    const initial = (await bootstrap.json()) as {
      organization: { id: string } | null
      entitlements: { accessMode: string; values: Record<string, boolean | number> } | null
    }

    expect(initial.organization).not.toBeNull()
    expect(initial.entitlements?.accessMode).toBe('FULL')
    expect(initial.entitlements?.values['analytics.dashboard']).toBe(true)

    const effective = await boot.app.request(
      `/v1/me/entitlements?workspaceId=${encodeURIComponent(initial.organization!.id)}`,
      { headers },
    )
    expect(effective.status).toBe(200)
    expect(await effective.json()).toEqual(initial.entitlements)
  })
  it('keeps expired workspaces readable but blocks paid writes', async () => {
    const now = new Date('2026-10-10T12:00:00.000Z')
    const boot = await bootstrapDemoApi({
      now: () => now,
      corsOrigins: [],
    })
    const userId = 'expired_user'
    const workspaceId = 'expired_ws'
    const at = '2026-09-29T10:00:00.000Z'

    await boot.auth.store.ensureUser({
      id: userId,
      email: 'expired@example.com',
      displayName: 'Expired Owner',
      firstName: 'Expired',
      lastName: 'Owner',
      emailVerifiedAt: at,
      status: 'ACTIVE',
      createdAt: at,
      updatedAt: at,
      disabledAt: null,
    })
    await boot.runtime.store.createOwnedWorkspace(
      {
        id: workspaceId,
        name: 'Expired Workspace',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: {
          maxBusinessConnections: 3,
          maxUsers: 5,
          maxLocations: 3,
          historyDays: 90,
          aiEnabled: false,
          advancedInsights: false,
          exportEnabled: false,
        },
        expectedBusinessSources: 1,
      },
      userId,
    )
    const workspaceRepo = await boot.runtime.store.forWorkspace(workspaceId)
    await workspaceRepo.advanceOnboarding({ type: 'INITIAL_SYNC_SUCCEEDED', provider: 'rest' }, at)
    await boot.runtime.store.claimTrialGrant({
      id: 'expired_trial',
      userId,
      workspaceId,
      startedAt: at,
      endsAt: '2026-10-06T10:00:00.000Z',
      source: 'FIRST_INTEGRATION_ACTIVATED',
      createdAt: at,
    })

    const session = await boot.auth.issueSession(userId, 'entitlements-test')
    const headers = { authorization: `Bearer ${session.accessToken}` }

    const snapshot = await boot.app.request(
      `/v1/me/entitlements?workspaceId=${workspaceId}`,
      { headers },
    )
    expect(snapshot.status).toBe(200)
    expect(await snapshot.json()).toMatchObject({ accessMode: 'READ_ONLY' })

    const connections = await boot.app.request(
      `/v1/workspaces/${workspaceId}/connections`,
      { headers },
    )
    expect(connections.status).toBe(200)

    const manualSync = await boot.app.request(
      `/v1/workspaces/${workspaceId}/connections/missing/sync`,
      { method: 'POST', headers },
    )
    expect(manualSync.status).toBe(403)
    expect(await manualSync.json()).toMatchObject({
      error: { code: 'WRITE_ACCESS_REQUIRED' },
    })

    const restProbe = await boot.app.request(
      `/v1/workspaces/${workspaceId}/sources/rest/test`,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    )
    expect(restProbe.status).toBe(403)
    expect(await restProbe.json()).toMatchObject({
      error: { code: 'WRITE_ACCESS_REQUIRED' },
    })
  })

})
