import type {
  ApiErrorDto,
  AuthSessionDto,
  DashboardDto,
  DashboardLayoutResponseDto,
  KpiPreferenceDto,
} from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import type { MetricResult } from '@aera/domain'
import { selectHomeKpis } from '@aera/semantic-layer'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { kpiDto } from './present'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let member: string

const path = `/v1/workspaces/${DEMO_WORKSPACE_ID}/kpi-preference`

function call(token: string, method = 'GET', body?: unknown, url = path) {
  return ctx.app.request(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function json<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200)
  return (await response.json()) as T
}

beforeAll(async () => {
  ctx = await bootstrapDemoApi()
  const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await res.json()) as AuthSessionDto).accessToken
  await ctx.runtime.store.addMembership({
    workspaceId: DEMO_WORKSPACE_ID,
    userId: 'user_kpi_member',
    role: 'member',
  })
  member = (await ctx.auth.issueSession('user_kpi_member', 'test')).accessToken
})

describe('api: pinned KPI preference', () => {
  it('starts in auto mode with the automatic selection and marks every option', async () => {
    const pref = await json<KpiPreferenceDto>(await call(member))
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    expect(pref.mode).toBe('auto')
    expect(pref.pinned).toEqual([])
    expect(pref.keys).toEqual(selectHomeKpis(await repo.listConnections()))
    expect(pref.limits).toEqual({ min: 3, max: 4 })
    expect(pref.options.map((o) => o.key)).toContain('expected_revenue')
    for (const option of pref.options) {
      expect(typeof option.available).toBe('boolean')
      if (!option.available) expect(option.unavailableReason).toBeDefined()
    }
    for (const kpi of pref.kpis) {
      expect(['up', 'down', 'flat', null]).toContain(kpi.direction)
      if (kpi.comparisonValue === null) {
        expect(kpi.delta).toBeNull()
        expect(kpi.comparisonAvailability).toBe('unavailable')
      }
    }
  })

  it('saves 3–4 keys for the calling user only and the dashboard follows', async () => {
    const chosen = ['customers', 'completed_outcomes', 'verified_paid_revenue']
    const saved = await json<KpiPreferenceDto>(await call(member, 'PUT', { metricKeys: chosen }))
    expect(saved.mode).toBe('pinned')
    expect(saved.pinned).toEqual(chosen)
    expect(saved.keys).toEqual(chosen)
    expect(saved.kpis.map((k) => k.key)).toEqual(chosen)

    const dashboard = await json<DashboardDto>(
      await call(member, 'GET', undefined, `/v1/workspaces/${DEMO_WORKSPACE_ID}/dashboard`),
    )
    expect(dashboard.kpis.map((k) => k.key)).toEqual(chosen)

    const ownerPref = await json<KpiPreferenceDto>(await call(owner))
    expect(ownerPref.mode).toBe('auto')
    const ownerDashboard = await json<DashboardDto>(
      await call(owner, 'GET', undefined, `/v1/workspaces/${DEMO_WORKSPACE_ID}/dashboard`),
    )
    expect(ownerDashboard.kpis.map((k) => k.key)).toEqual(ownerPref.keys)

    const four = [...chosen, 'repeat_customer_rate']
    expect(
      (await json<KpiPreferenceDto>(await call(member, 'PUT', { metricKeys: four }))).keys,
    ).toEqual(four)
  })

  it('keeps the rest of an existing layout when the KPI choice changes', async () => {
    const layoutPath = `/v1/workspaces/${DEMO_WORKSPACE_ID}/dashboard-layouts/overview`
    const before = await json<DashboardLayoutResponseDto>(
      await call(member, 'GET', undefined, layoutPath),
    )
    const layout = before.layout!
    const hidden = layout.widgets.map((w) =>
      w.type === 'performance' ? { ...w, visible: false } : w,
    )
    await json(
      await call(
        member,
        'PUT',
        { dashboardId: 'overview', schemaVersion: 1, widgets: hidden },
        layoutPath,
      ),
    )
    await json(
      await call(member, 'PUT', {
        metricKeys: ['customers', 'completed_outcomes', 'lead_to_completed_rate'],
      }),
    )
    const after = await json<DashboardLayoutResponseDto>(
      await call(member, 'GET', undefined, layoutPath),
    )
    expect(after.layout!.widgets.find((w) => w.type === 'performance')!.visible).toBe(false)
    expect(after.layout!.widgets.find((w) => w.type === 'kpi_strip')!.config).toEqual({
      metricKeys: ['customers', 'completed_outcomes', 'lead_to_completed_rate'],
    })
  })

  it('reset returns to auto and keeps the layout', async () => {
    const reset = await json<KpiPreferenceDto>(await call(member, 'DELETE'))
    expect(reset.mode).toBe('auto')
    expect(reset.pinned).toEqual([])
    const layout = await json<DashboardLayoutResponseDto>(
      await call(
        member,
        'GET',
        undefined,
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/dashboard-layouts/overview`,
      ),
    )
    expect(layout.layout!.widgets.find((w) => w.type === 'kpi_strip')!.config).toEqual({})
    const again = await json<KpiPreferenceDto>(await call(owner, 'DELETE'))
    expect(again.mode).toBe('auto')
  })

  it('rejects fewer than 3, more than 4, duplicate and unsupported keys', async () => {
    for (const metricKeys of [
      ['customers', 'completed_outcomes'],
      [
        'customers',
        'completed_outcomes',
        'verified_paid_revenue',
        'repeat_customer_rate',
        'new_intents',
      ],
      ['customers', 'customers', 'completed_outcomes'],
      ['customers', 'completed_outcomes', 'cac'],
    ]) {
      const response = await call(member, 'PUT', { metricKeys })
      expect(response.status).toBe(400)
      expect(((await response.json()) as ApiErrorDto).error.code).toBe('VALIDATION_FAILED')
    }
    expect((await call(member, 'PUT', { metricKeys: ['customers'], extra: 1 })).status).toBe(400)
  })

  it('does not expose another workspace', async () => {
    const response = await call(owner, 'GET', undefined, '/v1/workspaces/ws_other/kpi-preference')
    expect(response.status).toBe(404)
  })
})

describe('kpiDto', () => {
  const base = (value: number | null, availability: MetricResult['availability'] = 'available') =>
    ({
      key: 'customers',
      unit: 'count',
      value,
      trust: value === null ? 'UNAVAILABLE' : 'VERIFIED',
      availability,
      provenance: [],
      calculatedAt: '2026-10-01T00:00:00.000Z',
      dataFreshnessSeconds: 0,
      calculationVersion: 1,
    }) as MetricResult

  it('reports delta and direction against the comparison period', () => {
    expect(kpiDto(base(12), base(10))).toMatchObject({ delta: 2, direction: 'up' })
    expect(kpiDto(base(8), base(10))).toMatchObject({ delta: -2, direction: 'down' })
    expect(kpiDto(base(10), base(10))).toMatchObject({ delta: 0, direction: 'flat', change: 0 })
  })

  it('a missing comparison is unavailable, never 0%', () => {
    const dto = kpiDto(base(12), base(null, 'unavailable'))
    expect(dto).toMatchObject({
      comparisonValue: null,
      change: null,
      delta: null,
      direction: null,
      comparisonAvailability: 'unavailable',
    })
    expect(kpiDto(base(12), undefined).comparisonAvailability).toBe('unavailable')
    expect(kpiDto(base(null, 'unavailable'), base(10))).toMatchObject({
      value: null,
      delta: null,
      direction: null,
    })
  })
})
