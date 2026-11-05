import type {
  AnalyticsRecordsDto,
  AuthSessionDto,
  SavedChartDataDto,
  SavedChartSaveDto,
  SavedChartsDto,
} from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let member: string

const auth = (access: string) => ({ authorization: `Bearer ${access}` })
const charts = `/v1/workspaces/${DEMO_WORKSPACE_ID}/analytics/charts`
const get = (path: string, access = owner) => ctx.app.request(path, { headers: auth(access) })
const send = (path: string, method: string, body: unknown, access = owner) =>
  ctx.app.request(path, {
    method,
    headers: { ...auth(access), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

const spec = (extra: Record<string, unknown> = {}) => ({
  specVersion: 1,
  metricKey: 'verified_paid_revenue',
  groupBy: 'channel',
  periodDays: 30,
  chart: 'bar',
  filter: { connectionId: null, channel: null },
  ...extra,
})

beforeAll(async () => {
  ctx = await bootstrapDemoApi()
  const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await res.json()) as AuthSessionDto).accessToken
  const at = new Date().toISOString()
  await ctx.auth.store.ensureUser({
    id: 'usr_chart_member',
    email: 'chart-member@example.com',
    displayName: 'Member',
    createdAt: at,
    emailVerifiedAt: at,
  })
  const added = await send(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, 'POST', {
    email: 'chart-member@example.com',
    role: 'member',
  })
  expect(added.status).toBe(201)
  member = (await ctx.auth.issueSession('usr_chart_member', 'test')).accessToken
})

describe('saved charts («Сохранить в дашборд»)', () => {
  it('saves once per spec, recomputes live, and reconciles with the records endpoint', async () => {
    const first = await send(charts, 'POST', { title: 'Выручка по каналам', spec: spec() })
    expect(first.status).toBe(201)
    const saved = (await first.json()) as SavedChartSaveDto
    expect(saved.created).toBe(true)
    expect(saved.chart).toMatchObject({ visibility: 'personal', origin: 'ask_aera' })
    expect(saved.chart.specHash).toMatch(/^[a-f0-9]{64}$/)

    const again = await send(charts, 'POST', { title: 'Другое имя', spec: spec() })
    expect(again.status).toBe(200)
    expect((await again.json()) as SavedChartSaveDto).toMatchObject({
      created: false,
      chart: { id: saved.chart.id },
    })

    const data = (await (await get(`${charts}/${saved.chart.id}/data`)).json()) as SavedChartDataDto
    expect(data.metric.key).toBe('verified_paid_revenue')
    expect(data.buckets.length).toBeGreaterThan(0)
    const total = data.buckets.reduce((sum, bucket) => sum + bucket.value, 0)
    const records = (await (
      await get(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/analytics/metrics/verified_paid_revenue/records?from=${encodeURIComponent(data.period.from)}&to=${encodeURIComponent(data.period.to)}&groupBy=channel`,
      )
    ).json()) as AnalyticsRecordsDto
    expect(records.breakdown).toEqual(data.buckets)
    expect(total).toBe(records.total?.value)

    const audit = await (await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)).listAudit()
    const entry = audit.find((item) => item.action === 'saved_chart_created')
    expect(entry?.details).not.toHaveProperty('title')
  })

  it('rejects free text, ratios and unknown connections inside the spec', async () => {
    const bad = [
      spec({ note: '+7 912 345-67-89' }),
      spec({ filter: { connectionId: null, channel: null, phone: '79123456789' } }),
      spec({ metricKey: 'lead_to_completed_rate' }),
      spec({ metricKey: 'not_a_metric' }),
      spec({ specVersion: 2 }),
      spec({ periodDays: 365 }),
      spec({ filter: { connectionId: 'conn_missing', channel: null } }),
    ]
    for (const body of bad)
      expect((await send(charts, 'POST', { title: 'x', spec: body })).status).toBe(400)
    expect((await send(charts, 'POST', { title: '', spec: spec() })).status).toBe(400)
    expect((await send(charts, 'POST', { title: 'a\u0000b', spec: spec() })).status).toBe(400)
  })

  it('keeps personal charts private, shared charts need the manage permission', async () => {
    const mine = (await (
      await send(charts, 'POST', { title: 'Мой', spec: spec({ groupBy: 'week' }) }, member)
    ).json()) as SavedChartSaveDto
    expect(mine.created).toBe(true)

    // The owner of the workspace does not see the member's personal chart.
    const ownerList = (await (await get(charts)).json()) as SavedChartsDto
    expect(ownerList.charts.some((chart) => chart.id === mine.chart.id)).toBe(false)
    expect((await get(`${charts}/${mine.chart.id}`)).status).toBe(404)
    expect((await send(`${charts}/${mine.chart.id}`, 'DELETE', {})).status).toBe(404)

    const sharedByMember = await send(
      charts,
      'POST',
      { title: 'Всем', visibility: 'shared', spec: spec({ groupBy: 'month' }) },
      member,
    )
    expect(sharedByMember.status).toBe(403)

    const shared = (await (
      await send(charts, 'POST', {
        title: 'Команде',
        visibility: 'shared',
        spec: spec({ groupBy: 'day', chart: 'line' }),
      })
    ).json()) as SavedChartSaveDto
    expect((await get(`${charts}/${shared.chart.id}/data`, member)).status).toBe(200)
    expect((await send(`${charts}/${shared.chart.id}`, 'DELETE', {}, member)).status).toBe(403)
    expect((await send(`${charts}/${shared.chart.id}`, 'DELETE', {})).status).toBe(204)
    expect((await get(`${charts}/${shared.chart.id}`)).status).toBe(404)
    expect((await send(`${charts}/${mine.chart.id}`, 'DELETE', {}, member)).status).toBe(204)
  })

  it('is tenant-isolated: another workspace cannot read or list these charts', async () => {
    const created = (await (
      await send(charts, 'POST', { title: 'Изоляция', spec: spec({ groupBy: 'connection' }) })
    ).json()) as SavedChartSaveDto
    const other = await send('/v1/workspaces', 'POST', {
      name: 'Other workspace',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      expectedBusinessSources: 1,
    })
    const workspace = (await other.json()) as { id: string }
    const otherCharts = `/v1/workspaces/${workspace.id}/analytics/charts`
    expect(((await (await get(otherCharts)).json()) as SavedChartsDto).charts).toEqual([])
    expect((await get(`${otherCharts}/${created.chart.id}`)).status).toBe(404)
    expect((await get(`${otherCharts}/${created.chart.id}/data`)).status).toBe(404)
    expect((await get(charts, member)).status).toBe(200)
  })
})
