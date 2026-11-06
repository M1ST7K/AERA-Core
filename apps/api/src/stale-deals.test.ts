import { MVP_ENTITLEMENTS, type CanonicalRecord, type Workspace } from '@aera/domain'
import { MemoryTenantStore, type WorkspaceRepository } from '@aera/ingestion'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { HttpError, type Env } from './http'
import { loadStaleDeals, registerStaleDealRoutes } from './stale-deals'

const NOW = new Date('2026-11-05T12:00:00.000Z')
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString()
const WS = 'ws_stale'

function record(id: string, connectionId: string, stageDays: number): CanonicalRecord {
  return {
    id,
    workspaceId: WS,
    connectionId,
    canonicalType: 'opportunity',
    source: { providerEntityType: 'lead', providerEntityId: id },
    state: 'qualified',
    mappingVersion: 1,
    attributes: { funnelStage: { pipelineId: 'p1', stageId: 's1', observedAt: ago(stageDays) } },
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: ['status'],
    occurredAt: ago(60),
    updatedAt: ago(0),
    deleted: false,
    provenance: { provider: 'test', connectorVersion: '1' },
  }
}

describe('loadStaleDeals', () => {
  it('skips deals of disconnected sources and applies source required fields', async () => {
    const repo = {
      listRecords: async () => [record('a', 'c1', 20), record('b', 'c2', 20), record('c', 'c1', 3)],
      listConnections: async () => [
        { id: 'c1', health: { status: 'healthy' } },
        { id: 'c2', health: { status: 'disconnected' } },
      ],
      getMapping: async (id: string) =>
        id === 'c1'
          ? {
              requiredFields: [
                {
                  providerEntityType: 'lead',
                  canonicalType: 'opportunity',
                  fields: ['status', 'price'],
                },
              ],
            }
          : undefined,
      getStaleDealPolicy: async () => undefined,
    } as unknown as WorkspaceRepository
    const result = await loadStaleDeals(repo, NOW)
    expect(result.isDefaultPolicy).toBe(true)
    expect(result.deals.map((deal) => [deal.recordId, deal.missingFields])).toEqual([
      ['a', ['price']],
    ])
  })
})

async function app() {
  const store = new MemoryTenantStore()
  const workspace: Workspace = {
    id: WS,
    name: 'Stale',
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
  await store.createWorkspace(workspace)
  for (const [userId, role] of [
    ['owner', 'owner'],
    ['member', 'member'],
  ] as const)
    await store.addMembership({
      workspaceId: WS,
      userId,
      role,
      status: 'active',
      joinedAt: ago(100),
    })
  const hono = new Hono<Env>().basePath('/v1')
  hono.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status as 400)
      : c.json({ error: String(error) }, 500),
  )
  registerStaleDealRoutes(hono, {
    auth: {
      resolveAccess: async (token: string | undefined) => ({ userId: token ?? '' }),
    } as never,
    store,
    now: () => NOW,
  })
  const call = (user: string, method: string, path: string, body?: unknown) =>
    hono.request(`/v1/workspaces/${WS}/stale-deals${path}`, {
      method,
      headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  return { call, store }
}

describe('stale deal routes', () => {
  it('lists with the default policy, then the owner saves one and it is audited', async () => {
    const { call, store } = await app()
    const first = (await (await call('member', 'GET', '')).json()) as Record<string, unknown>
    expect(first).toMatchObject({
      isDefaultPolicy: true,
      total: 0,
      deals: [],
      canManagePolicy: false,
    })
    expect((first.policy as { defaultDays: number }).defaultDays).toBe(14)

    const saved = await call('owner', 'PUT', '/policy', {
      defaultDays: 7,
      rules: [{ pipelineId: 'p1', stageId: 'paused', days: null }],
      keyFields: ['price'],
    })
    expect(saved.status).toBe(200)
    const policy = (await (await call('member', 'GET', '/policy')).json()) as Record<
      string,
      unknown
    >
    expect(policy).toMatchObject({
      isDefaultPolicy: false,
      updatedAt: NOW.toISOString(),
      policy: { defaultDays: 7 },
    })
    const audit = await (await store.forWorkspace(WS)).listAudit()
    expect(audit.map((entry) => entry.action)).toContain('stale_deal_policy_changed')
  })

  it('members cannot change the policy and bad policies are rejected', async () => {
    const { call } = await app()
    expect((await call('member', 'PUT', '/policy', { defaultDays: 7 })).status).toBe(403)
    expect((await call('owner', 'PUT', '/policy', { defaultDays: 0 })).status).toBe(400)
    expect((await call('owner', 'PUT', '/policy', { recipients: ['stranger'] })).status).toBe(400)
    expect((await call('owner', 'PUT', '/policy', { recipients: ['member'] })).status).toBe(200)
    expect((await call('stranger', 'GET', '')).status).toBe(404)
  })
})
