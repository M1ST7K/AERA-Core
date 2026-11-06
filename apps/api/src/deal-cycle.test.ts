import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { dealCycleDigestLine, registerDealCycleRoutes } from './deal-cycle'
import { HttpError, type Env } from './http'

const NOW = new Date('2026-11-06T12:00:00.000Z')
const WS = 'ws_cycle'

describe('deal cycle digest line', () => {
  it('shows the median with the previous period, and nothing without deals', () => {
    expect(
      dealCycleDigestLine(
        {
          current: { deals: 8, medianDays: 12.5, averageDays: 14, approximate: false },
          previous: { deals: 5, medianDays: 15, averageDays: 15, approximate: false },
        },
        'ru',
      ),
    ).toBe('Цикл сделки (30 дн.): <b>12,5 дн.</b> (было 15) · 8 сд.')
    expect(
      dealCycleDigestLine(
        {
          current: { deals: 0, medianDays: null, averageDays: null, approximate: false },
          previous: { deals: 5, medianDays: 15, averageDays: 15, approximate: false },
        },
        'ru',
      ),
    ).toBeNull()
  })
})

describe('deal cycle routes', () => {
  it('reports an empty cycle as null and lets only a manager change the stages', async () => {
    const store = new MemoryTenantStore()
    const workspace: Workspace = {
      id: WS,
      name: 'Cycle',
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
    registerDealCycleRoutes(hono, {
      auth: { resolveAccess: async (token?: string) => ({ userId: token ?? '' }) } as never,
      store,
      now: () => NOW,
    })
    const call = (user: string, method: string, path: string, body?: unknown) =>
      hono.request(`/v1/workspaces/${WS}/deal-cycle${path}`, {
        method,
        headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    const first = (await (await call('member', 'GET', '?days=90')).json()) as Record<
      string,
      unknown
    >
    expect(first).toMatchObject({
      days: 90,
      isDefaultPolicy: true,
      canManagePolicy: false,
      current: { deals: 0, medianDays: null },
      byOwner: [],
    })
    const rule = { rules: [{ pipelineId: 'p', fromStageId: 'KP', toStageId: null }] }
    expect((await call('member', 'PUT', '/policy', rule)).status).toBe(403)
    expect((await call('owner', 'PUT', '/policy', { rules: 'x' })).status).toBe(400)
    expect((await call('owner', 'PUT', '/policy', rule)).status).toBe(200)
    const audit = await (await store.forWorkspace(WS)).listAudit()
    expect(audit.map((entry) => entry.action)).toContain('deal_cycle_policy_changed')
  })
})
