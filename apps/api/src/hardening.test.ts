import type { BootstrapDto, MeDto } from '@aera/contracts'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const NOW = '2026-10-05T09:00:00.000Z'

async function seedUser(
  boot: Awaited<ReturnType<typeof bootstrapDemoApi>>,
  input: { id: string; email: string; name: string },
) {
  await boot.auth.store.ensureUser({
    id: input.id,
    email: input.email,
    displayName: input.name,
    firstName: input.name,
    lastName: null,
    emailVerifiedAt: NOW,
    status: 'ACTIVE',
    createdAt: NOW,
    updatedAt: NOW,
    disabledAt: null,
  })
  return boot.auth.issueSession(input.id, 'phase12-hardening')
}

async function seedWorkspace(
  boot: Awaited<ReturnType<typeof bootstrapDemoApi>>,
  input: { id: string; name: string; ownerId: string },
) {
  await boot.runtime.store.createWorkspace({
    id: input.id,
    name: input.name,
    baseCurrency: 'RUB',
    timezone: 'UTC',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
  })
  await boot.runtime.store.addMembership({
    workspaceId: input.id,
    userId: input.ownerId,
    role: 'owner',
  })
}

describe('Phase 12 hardening: tenant isolation', () => {
  it('fails closed across read and mutation surfaces for another tenant', async () => {
    const boot = await bootstrapDemoApi({ corsOrigins: [] })
    const attacker = await seedUser(boot, {
      id: 'user_phase12_attacker',
      email: 'phase12-attacker@aera.invalid',
      name: 'Attacker',
    })
    await seedUser(boot, {
      id: 'user_phase12_victim',
      email: 'phase12-victim@aera.invalid',
      name: 'Victim',
    })
    await seedWorkspace(boot, {
      id: 'ws_phase12_attacker',
      name: 'Attacker Workspace',
      ownerId: 'user_phase12_attacker',
    })
    await seedWorkspace(boot, {
      id: 'ws_phase12_victim',
      name: 'Victim Workspace',
      ownerId: 'user_phase12_victim',
    })

    const headers = {
      authorization: `Bearer ${attacker.accessToken}`,
      'content-type': 'application/json',
    }

    const me = (await (
      await boot.app.request('/v1/me', { headers })
    ).json()) as MeDto
    expect(me.workspaces.map((workspace) => workspace.id)).toEqual(['ws_phase12_attacker'])

    const bootstrap = (await (
      await boot.app.request('/v1/bootstrap', { headers })
    ).json()) as BootstrapDto
    expect(bootstrap.organizations.map((workspace) => workspace.id)).toEqual([
      'ws_phase12_attacker',
    ])
    expect(bootstrap.organization?.id).toBe('ws_phase12_attacker')

    const victim = 'ws_phase12_victim'
    const reads = [
      `/v1/workspaces/${victim}/dashboard`,
      `/v1/workspaces/${victim}/revenue`,
      `/v1/workspaces/${victim}/sources`,
      `/v1/workspaces/${victim}/data-quality`,
      `/v1/workspaces/${victim}/insights`,
      `/v1/workspaces/${victim}/connections`,
      `/v1/workspaces/${victim}/billing`,
      `/v1/workspaces/${victim}/team`,
      `/v1/me/entitlements?workspaceId=${victim}`,
    ]

    for (const path of reads) {
      const response = await boot.app.request(path, { headers })
      expect(response.status, `${path} must hide another tenant`).toBe(404)
    }

    const mutations: Array<{
      path: string
      method: 'PATCH' | 'POST'
      body?: unknown
    }> = [
      {
        path: `/v1/workspaces/${victim}`,
        method: 'PATCH',
        body: { name: 'Compromised Workspace' },
      },
      {
        path: `/v1/workspaces/${victim}/team/invites`,
        method: 'POST',
        body: { email: 'attacker-controlled@example.com', role: 'member' },
      },
      {
        path: `/v1/workspaces/${victim}/connections/nonexistent/sync`,
        method: 'POST',
      },
    ]

    for (const request of mutations) {
      const response = await boot.app.request(request.path, {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      })
      expect(response.status, `${request.method} ${request.path} must hide another tenant`).toBe(
        404,
      )
    }

    const victimRecord = await (await boot.runtime.store.forWorkspace(victim)).getWorkspace()
    expect(victimRecord.name).toBe('Victim Workspace')
  })
})
