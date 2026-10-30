import type { AuthService } from '@aera/auth'
import { DEFAULT_CLIENT_RISK_RULES, type Workspace } from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { Env } from './http'
import { registerClientRiskSettingsRoutes } from './client-risk-settings'

const baseWorkspace = (): Workspace => ({
  id: 'ws',
  name: 'Workspace',
  status: 'active',
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru',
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
})

describe('client risk settings API', () => {
  it('reads defaults, applies a partial patch and resets with null', async () => {
    let workspace = baseWorkspace()
    const audits: unknown[] = []
    const repo = {
      workspaceId: 'ws',
      getWorkspace: async () => workspace,
      updateWorkspace: async (patch: { clientRiskRules?: Workspace['clientRiskRules'] | null }) => {
        workspace = {
          ...workspace,
          ...(patch.clientRiskRules === null
            ? { clientRiskRules: undefined }
            : patch.clientRiskRules === undefined
              ? {}
              : { clientRiskRules: patch.clientRiskRules }),
        }
        return workspace
      },
      appendAudit: async (entry: unknown) => {
        audits.push(entry)
      },
    } as unknown as WorkspaceRepository
    const store = {
      listMemberships: async () => [
        {
          id: 'mem',
          workspaceId: 'ws',
          userId: 'owner',
          role: 'owner',
          status: 'active',
          invitedAt: null,
          joinedAt: '2026-10-30T12:00:00.000Z',
          createdAt: '2026-10-30T12:00:00.000Z',
        },
      ],
      forWorkspace: async () => repo,
    } as unknown as TenantStore
    const auth = {
      resolveAccess: async () => ({ userId: 'owner' }),
    } as unknown as AuthService
    const app = new Hono<Env>()
    registerClientRiskSettingsRoutes(app, {
      auth,
      store,
      now: () => new Date('2026-10-30T12:00:00.000Z'),
    })

    const get = await app.request('/workspaces/ws/client-risk/rules', {
      headers: { authorization: 'Bearer test' },
    })
    expect(get.status).toBe(200)
    expect(await get.json()).toEqual({ rules: DEFAULT_CLIENT_RISK_RULES })

    const patch = await app.request('/workspaces/ws/client-risk/rules', {
      method: 'PATCH',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ rules: { overdueDays: 7, npsAtMost: null } }),
    })
    expect(patch.status).toBe(200)
    expect((await patch.json()).rules).toMatchObject({ overdueDays: 7, npsAtMost: null })
    expect(audits).toHaveLength(1)

    const reset = await app.request('/workspaces/ws/client-risk/rules', {
      method: 'PATCH',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ rules: null }),
    })
    expect(reset.status).toBe(200)
    expect(await reset.json()).toEqual({ rules: DEFAULT_CLIENT_RISK_RULES })
    expect(audits).toHaveLength(2)
  })
})
