import { MemoryAuthDelivery } from '@aera/auth'
import type { AdminSearchDto, AdminWorkspaceDetailDto, AuthSessionDto } from '@aera/contracts'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

describe('platform admin HTTP boundary', () => {
  it('keeps public registration at platform USER and denies customer access to /admin', async () => {
    const delivery = new MemoryAuthDelivery()
    const boot = await bootstrapDemoApi({ corsOrigins: [], authDelivery: delivery })
    const registered = await boot.auth.register(
      {
        email: 'customer-owner@example.com',
        password: 'customer owner password',
        firstName: 'Customer',
      },
      'admin-boundary-test',
    )
    expect(registered.user.platformRole).toBe('USER')
    await boot.auth.verifyEmail(delivery.verification.at(-1)!.token, 'admin-boundary-test')
    await boot.runtime.store.createOwnedWorkspace(
      {
        id: 'customer_owner_ws',
        name: 'Customer Owner Workspace',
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
      },
      registered.user.id,
    )

    const denied = await boot.app.request('/v1/admin/search?q=customer', {
      headers: { authorization: `Bearer ${registered.session.accessToken}` },
    })
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({
      error: { code: 'PLATFORM_PERMISSION_DENIED' },
    })
  })

  it('lets ADMIN search users/workspaces/integrations and inspect a workspace without secrets', async () => {
    const boot = await bootstrapDemoApi({ corsOrigins: [] })
    const session = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    expect(session.user.platformRole).toBe('ADMIN')
    const headers = { authorization: `Bearer ${session.accessToken}` }

    const userSearch = await boot.app.request('/v1/admin/search?q=user_demo_owner', { headers })
    expect(userSearch.status).toBe(200)
    const users = (await userSearch.json()) as AdminSearchDto
    expect(users.users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'user_demo_owner', platformRole: 'ADMIN' }),
      ]),
    )

    const integrationSearch = await boot.app.request(
      `/v1/admin/search?q=${encodeURIComponent(DEMO_CONNECTIONS.crm)}`,
      { headers },
    )
    expect(integrationSearch.status).toBe(200)
    expect(((await integrationSearch.json()) as AdminSearchDto).integrations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workspaceId: DEMO_WORKSPACE_ID,
          id: DEMO_CONNECTIONS.crm,
        }),
      ]),
    )

    const detailResponse = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}`,
      { headers },
    )
    expect(detailResponse.status).toBe(200)
    const detail = (await detailResponse.json()) as AdminWorkspaceDetailDto
    expect(detail.workspace.id).toBe(DEMO_WORKSPACE_ID)
    expect(detail.members).toEqual(
      expect.arrayContaining([expect.objectContaining({ userId: 'user_demo_owner', role: 'owner' })]),
    )
    expect(detail.integrations.map((item) => item.id)).toContain(DEMO_CONNECTIONS.crm)

    const serialized = JSON.stringify(detail)
    expect(serialized).not.toMatch(/passwordHash|refreshHash|accessHash|ciphertext|tokenHash/i)
  })

  it('allows SUPPORT to use read-only admin inspection without workspace membership', async () => {
    const boot = await bootstrapDemoApi({ corsOrigins: [] })
    const at = new Date().toISOString()
    await boot.auth.store.ensureUser({
      id: 'support_operator',
      email: 'support@aera.invalid',
      displayName: 'Support Operator',
      firstName: 'Support',
      lastName: 'Operator',
      emailVerifiedAt: at,
      status: 'ACTIVE',
      platformRole: 'SUPPORT',
      createdAt: at,
      updatedAt: at,
      disabledAt: null,
    })
    const support = await boot.auth.issueSession('support_operator', 'support-test')
    expect(await boot.runtime.store.listMemberships('support_operator')).toEqual([])

    const response = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}`,
      { headers: { authorization: `Bearer ${support.accessToken}` } },
    )
    expect(response.status).toBe(200)
  })

  it('rejects unbounded or meaningless admin search queries', async () => {
    const boot = await bootstrapDemoApi({ corsOrigins: [] })
    const session = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const headers = { authorization: `Bearer ${session.accessToken}` }
    expect((await boot.app.request('/v1/admin/search?q=x', { headers })).status).toBe(400)
    expect(
      (
        await boot.app.request(`/v1/admin/search?q=${'x'.repeat(121)}`, {
          headers,
        })
      ).status,
    ).toBe(400)
  })
})
