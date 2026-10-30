import { emptyAnalyticsViewState, MVP_ENTITLEMENTS } from '@aera/domain'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import type { AnalyticsViewDto, AuthSessionDto, DashboardDto } from '@aera/contracts'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

const auth = (access = token) => ({ authorization: `Bearer ${access}` })
const get = (path: string, access = token) =>
  ctx.app.request(`/v1${path}`, { headers: auth(access) })
const send = (path: string, method: string, body: unknown, access = token) =>
  ctx.app.request(`/v1${path}`, {
    method,
    headers: { ...auth(access), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

beforeAll(async () => {
  ctx = await bootstrapDemoApi()
  const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await res.json()) as AuthSessionDto).accessToken
})

describe('analytics explorer', () => {
  it('narrows aggregates by channel, owner, funnel and connection, and nulls a missing team', async () => {
    const open = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard`)
    ).json()) as DashboardDto
    const paid = open.kpis.find((metric) => metric.key === 'verified_paid_revenue')
    expect(paid?.value).not.toBeNull()
    expect(open.limitations).toBeUndefined()

    const nonsense = (await (
      await get(
        `/workspaces/${DEMO_WORKSPACE_ID}/dashboard?channel=${encodeURIComponent('not-a-channel')}`,
      )
    ).json()) as DashboardDto
    const filteredPaid = nonsense.kpis.find((metric) => metric.key === 'verified_paid_revenue')
    expect(filteredPaid?.value).not.toBe(paid?.value)
    expect(nonsense.limitations?.some((item) => item.dimension === 'channel')).toBe(true)

    const team = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard?teamId=team_missing`)
    ).json()) as DashboardDto
    const teamPaid = team.kpis.find((metric) => metric.key === 'verified_paid_revenue')
    expect(teamPaid?.value).toBeNull()
    expect(teamPaid?.unavailableReason).toBe('DIMENSION_UNAVAILABLE')
    expect(teamPaid?.value).not.toBe(0)
    expect(team.limitations).toEqual([{ code: 'TEAM_DIMENSION_ABSENT', dimension: 'team' }])

    const unknown = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/sources?connectionId=conn_missing`)
    ).json()) as { rows: unknown[]; limitations: Array<{ code: string }> }
    expect(unknown.rows).toEqual([])
    expect(unknown.limitations[0]?.code).toBe('UNKNOWN_CONNECTION')

    const funnel = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard?funnelKey=sessions`)
    ).json()) as DashboardDto
    expect(funnel.kpis.find((metric) => metric.key === 'verified_paid_revenue')?.value).not.toBe(
      paid?.value,
    )

    const dimensions = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/dimensions`)
    ).json()) as {
      team: { available: boolean; reason: string }
      owners: Array<{ id: string }>
      channels: string[]
    }
    expect(dimensions.team).toEqual({ available: false, reason: 'TEAM_DIMENSION_ABSENT' })
    expect(dimensions.channels.length).toBeGreaterThan(0)
    if (dimensions.owners[0]) {
      const owned = (await (
        await get(
          `/workspaces/${DEMO_WORKSPACE_ID}/dashboard?ownerId=${encodeURIComponent(dimensions.owners[0].id)}`,
        )
      ).json()) as DashboardDto
      expect(owned.limitations?.some((item) => item.dimension === 'owner')).toBe(true)
      expect(owned.kpis.find((metric) => metric.key === 'verified_paid_revenue')?.value).not.toBe(
        paid?.value,
      )
    }
  })

  it('stores a personal view, resolves it by id, and rejects chart size', async () => {
    const state = emptyAnalyticsViewState(30)
    state.channel = 'ads'
    state.modules = [...state.modules].reverse().map((module, order) => ({ ...module, order }))
    const created = await send(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/views`, 'POST', {
      name: 'Ads week',
      visibility: 'personal',
      isDefault: true,
      state,
    })
    expect(created.status).toBe(201)
    const view = (await created.json()) as AnalyticsViewDto
    expect(view.version).toBe(1)
    const loaded = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/views/${view.id}`)
    ).json()) as AnalyticsViewDto
    expect(loaded.state.channel).toBe('ads')
    expect(loaded.state.modules[0]?.order).toBe(0)
    const fallback = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/views/default`)
    ).json()) as { view: AnalyticsViewDto }
    expect(fallback.view.id).toBe(view.id)

    const sized = await send(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/views`, 'POST', {
      name: 'Sized',
      visibility: 'personal',
      isDefault: false,
      state: { ...state, modules: state.modules.map((module) => ({ ...module, w: 4 })) },
    })
    expect(sized.status).toBe(422)
    expect(((await sized.json()) as { error: { code: string } }).error.code).toBe(
      'CHART_SIZE_UNSUPPORTED',
    )
  })

  it('keeps annotations on the period they affect', async () => {
    const board = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard`)
    ).json()) as DashboardDto
    const created = await send(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/annotations`, 'POST', {
      body: 'Tracking gap',
      metricKey: 'verified_paid_revenue',
      periodFrom: board.period.from,
      periodTo: board.period.to,
    })
    expect(created.status).toBe(201)
    const listed = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/annotations`)
    ).json()) as { annotations: Array<{ body: string }> }
    expect(listed.annotations.some((item) => item.body === 'Tracking gap')).toBe(true)
    const outside = (await (
      await get(
        `/workspaces/${DEMO_WORKSPACE_ID}/analytics/annotations?from=2020-01-01T00:00:00.000Z&to=2020-01-02T00:00:00.000Z`,
      )
    ).json()) as { annotations: unknown[] }
    expect(outside.annotations).toEqual([])
  })

  it('explains paid and refunded as separate records and gates export by permission', async () => {
    const records = await get(
      `/workspaces/${DEMO_WORKSPACE_ID}/analytics/metrics/net_verified_revenue/records`,
    )
    expect(records.status).toBe(200)
    const body = (await records.json()) as {
      records: Array<{ revenueType: string | null; amountMinor: number | null }>
    }
    expect(body.records.every((row) => row.revenueType !== 'NET_VERIFIED_REVENUE')).toBe(true)
    expect(body.records.some((row) => row.amountMinor === 0 && row.revenueType === null)).toBe(
      false,
    )

    // No plan sets exportEnabled, so the permission (owner, admin) is the gate, not the plan.
    const owned = await get(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/export`)
    expect(owned.status).toBe(200)

    const at = new Date().toISOString()
    await ctx.auth.store.ensureUser({
      id: 'usr_analytics_member',
      email: 'member-analytics@example.com',
      displayName: 'Member',
      createdAt: at,
      emailVerifiedAt: at,
    })
    const added = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'member-analytics@example.com', role: 'member' }),
    })
    expect(added.status).toBe(201)
    const session = await ctx.auth.issueSession('usr_analytics_member', 'test')
    const forbidden = await get(
      `/workspaces/${DEMO_WORKSPACE_ID}/analytics/export`,
      session.accessToken,
    )
    expect(forbidden.status).toBe(403)
    const forbiddenBody = (await forbidden.json()) as {
      error: { code: string; requiredPermission?: string }
    }
    expect(forbiddenBody.error.code).toBe('PERMISSION_DENIED')
    expect(forbiddenBody.error.requiredPermission).toBe('analytics.export')

    const created = await send('/workspaces', 'POST', {
      name: 'Export workspace',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      expectedBusinessSources: 1,
    })
    expect(created.status).toBe(201)
    const workspace = (await created.json()) as { id: string }
    const memory = ctx.runtime.store as unknown as {
      data: Map<string, { workspace: { entitlements: { exportEnabled: boolean } } }>
    }
    const row = memory.data.get(workspace.id)
    expect(row).toBeTruthy()
    row!.workspace.entitlements = { ...MVP_ENTITLEMENTS, exportEnabled: true }
    const exported = await get(`/workspaces/${workspace.id}/analytics/export`)
    expect(exported.status).toBe(200)
    expect(exported.headers.get('content-type')).toContain('text/csv')
    const csv = await exported.text()
    expect(csv).toContain('verified_paid_revenue')
    expect(csv).toContain('refunded_revenue')
    expect(csv).not.toContain('verified_paid_revenue,refunded_revenue')
  })

  it('serves the deal forecast as expected revenue with its sources', async () => {
    const response = await get(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/deal-forecast`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({ version: 1, revenueType: 'EXPECTED_REVENUE' })
    expect(body).toHaveProperty('totals.byCategory.commit')
    expect(Array.isArray(body['items'])).toBe(true)
    expect((await get(`/workspaces/ws_other/analytics/deal-forecast`)).status).toBe(404)
  })
})
