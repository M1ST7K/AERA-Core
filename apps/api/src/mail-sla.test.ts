import { MVP_ENTITLEMENTS, type CanonicalRecord, type Workspace } from '@aera/domain'
import { MemoryTenantStore, type WorkspaceRepository } from '@aera/ingestion'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { HttpError, type Env } from './http'
import { loadMailSla, registerMailSlaRoutes } from './mail-sla'

// Wednesday 2026-11-04 12:00 Moscow.
const NOW = new Date('2026-11-04T09:00:00.000Z')
const msk = (day: number, hour: number) => new Date(Date.UTC(2026, 10, day, hour - 3)).toISOString()
const WS = 'ws_mail'

const base = (id: string, connectionId: string): Omit<CanonicalRecord, 'canonicalType'> => ({
  id,
  workspaceId: WS,
  connectionId,
  source: { providerEntityType: 'emails', providerEntityId: id },
  mappingVersion: 1,
  attributes: {},
  relations: {},
  identifiers: [],
  crossReferences: [],
  presentFields: [],
  occurredAt: msk(2, 10),
  updatedAt: msk(2, 10),
  deleted: false,
  provenance: { provider: 'test', connectorVersion: '1' },
})

const email = (
  id: string,
  direction: 'incoming' | 'outgoing',
  at: string,
  deal: string | null,
  connectionId = 'b24',
): CanonicalRecord => ({
  ...base(id, connectionId),
  canonicalType: 'communication',
  attributes: { channel: 'email', messageDirection: direction },
  relations: deal ? { outcome: { providerEntityType: 'deals', providerEntityId: deal } } : {},
  occurredAt: at,
})

const deal = (id: string, state: NonNullable<CanonicalRecord['state']>): CanonicalRecord => ({
  ...base(id, 'b24'),
  canonicalType: 'opportunity',
  source: { providerEntityType: 'deals', providerEntityId: id },
  state,
  attributes: { displayLabel: `Сделка ${id}` },
})

function repoWith(records: CanonicalRecord[]) {
  return {
    listRecords: async () => records,
    listConnections: async () => [
      {
        id: 'b24',
        displayName: 'Битрикс24',
        capabilities: { communications: true },
        health: { status: 'healthy' },
      },
      {
        id: 'gone',
        displayName: 'Old',
        capabilities: { communications: true },
        health: { status: 'disconnected' },
      },
    ],
    getMailSlaPolicy: async () => undefined,
    getWorkspace: async () => ({ timezone: 'Europe/Moscow' }),
  } as unknown as WorkspaceRepository
}

describe('loadMailSla', () => {
  it('builds threads from synced e-mail metadata, with deal names and sources', async () => {
    const result = await loadMailSla(
      repoWith([
        deal('1', 'qualified'),
        deal('2', 'completed'),
        email('e1', 'incoming', msk(2, 10), '1'),
        email('e2', 'outgoing', msk(2, 11), '1'),
        email('e3', 'incoming', msk(3, 9), '2'), // won deal: excluded
        email('e4', 'incoming', msk(3, 9), null), // no deal link: excluded
        email('e5', 'incoming', msk(3, 9), '1', 'gone'), // disconnected source: ignored
      ]),
      NOW,
    )
    expect(result.report).toMatchObject({ answered: 1, excluded: 2, waiting: 0, breached: 0 })
    const answered = result.report.threads.find((t) => t.status === 'answered')!
    expect(answered.businessMinutes).toBe(60)
    expect(result.dealLabel(answered)).toBe('Сделка 1')
    expect(result.sources).toEqual([
      { connectionId: 'b24', displayName: 'Битрикс24', status: 'healthy', emails: 4 },
    ])
  })
})

describe('mail SLA routes', () => {
  async function app() {
    const store = new MemoryTenantStore()
    const workspace: Workspace = {
      id: WS,
      name: 'Mail',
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
        joinedAt: NOW.toISOString(),
      })
    const hono = new Hono<Env>().basePath('/v1')
    hono.onError((error, c) =>
      error instanceof HttpError
        ? c.json({ error: { code: error.code } }, error.status as 400)
        : c.json({ error: String(error) }, 500),
    )
    registerMailSlaRoutes(hono, {
      auth: { resolveAccess: async (token?: string) => ({ userId: token ?? '' }) } as never,
      store,
      now: () => NOW,
    })
    const call = (user: string, method: string, path: string, body?: unknown) =>
      hono.request(`/v1/workspaces/${WS}/mail-sla${path}`, {
        method,
        headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    return { call, store }
  }

  it('reports no SLA without e-mail sources, then the owner sets the policy', async () => {
    const { call, store } = await app()
    const first = (await (await call('member', 'GET', '')).json()) as Record<string, unknown>
    expect(first).toMatchObject({
      isDefaultPolicy: true,
      canManagePolicy: false,
      sources: [],
      threads: [],
      medianMinutes: null,
    })
    expect((await call('member', 'PUT', '/policy', { targetMinutes: 60 })).status).toBe(403)
    expect((await call('owner', 'PUT', '/policy', { targetMinutes: 2 })).status).toBe(400)
    const saved = await call('owner', 'PUT', '/policy', {
      targetMinutes: 60,
      hours: { days: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 19 },
    })
    expect(saved.status).toBe(200)
    const policy = (await (await call('member', 'GET', '/policy')).json()) as Record<
      string,
      unknown
    >
    expect(policy).toMatchObject({ isDefaultPolicy: false, policy: { targetMinutes: 60 } })
    const audit = await (await store.forWorkspace(WS)).listAudit()
    expect(audit.map((entry) => entry.action)).toContain('mail_sla_policy_changed')
  })
})
