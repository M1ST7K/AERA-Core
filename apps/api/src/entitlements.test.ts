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
})
