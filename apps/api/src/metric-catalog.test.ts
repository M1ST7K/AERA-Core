import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import type { CatalogMetric, MetricValue } from './metric-catalog'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let member: string

const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const auth = (access: string) => ({ authorization: `Bearer ${access}` })
const get = (path: string, access = owner) => ctx.app.request(path, { headers: auth(access) })
const send = (path: string, method: string, body: unknown, access = owner) =>
  ctx.app.request(path, {
    method,
    headers: { ...auth(access), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

beforeAll(async () => {
  ctx = await bootstrapDemoApi()
  const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await res.json()) as AuthSessionDto).accessToken
  const at = new Date().toISOString()
  await ctx.auth.store.ensureUser({
    id: 'usr_metric_member',
    email: 'metric-member@example.com',
    displayName: 'Member',
    createdAt: at,
    emailVerifiedAt: at,
  })
  const added = await send(`${base}/members`, 'POST', {
    email: 'metric-member@example.com',
    role: 'member',
  })
  expect(added.status).toBe(201)
  member = (await ctx.auth.issueSession('usr_metric_member', 'test')).accessToken
})

describe('metric catalog', () => {
  it('lists analysis, CRM and every numeric field that arrived from a source', async () => {
    const res = await get(`${base}/metric-catalog?days=30`)
    expect(res.status).toBe(200)
    const { metrics } = (await res.json()) as { metrics: CatalogMetric[] }
    const ids = new Set(metrics.map((metric) => metric.id))
    expect(ids.size).toBe(metrics.length)
    expect(ids.has('a.verified_paid_revenue')).toBe(true)
    expect(ids.has('crm.open_deals')).toBe(true)
    const source = metrics.filter((metric) => metric.family === 'source')
    expect(source.length).toBeGreaterThan(0)
    for (const metric of source) {
      expect(metric.connectionId).not.toBeNull()
      expect(metric.sourceName).toBeTruthy()
      if (metric.unit === 'money') expect(metric.currency).toMatch(/^[A-Z]{3}$/)
    }
  })

  it('returns values whose series add up to the value, and null instead of 0 when unknown', async () => {
    const { metrics } = (await (await get(`${base}/metric-catalog?days=30`)).json()) as {
      metrics: CatalogMetric[]
    }
    const ids = metrics
      .filter((metric) => metric.family === 'source')
      .slice(0, 10)
      .map((metric) => metric.id)
    const res = await get(`${base}/metric-catalog/values?days=30&ids=${ids.join(',')}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { values: MetricValue[]; missing: string[] }
    expect(body.missing).toEqual([])
    for (const value of body.values) {
      if (value.value === null) {
        expect(value.availability).not.toBe('ready')
        continue
      }
      const total = (value.series ?? []).reduce((sum, point) => sum + point.value, 0)
      expect(total).toBeCloseTo(value.value, 6)
    }
  })

  it('exports the same values as the widgets, with a manifest; members cannot export', async () => {
    const { metrics } = (await (await get(`${base}/metric-catalog?days=30`)).json()) as {
      metrics: CatalogMetric[]
    }
    const ids = metrics.slice(0, 6).map((metric) => metric.id)
    const values = (await (
      await get(`${base}/metric-catalog/values?days=30&ids=${ids.join(',')}`)
    ).json()) as { values: MetricValue[] }
    const exported = await get(`${base}/metric-catalog/export?days=30&ids=${ids.join(',')}`)
    expect(exported.status).toBe(200)
    const body = (await exported.json()) as {
      manifest: { timezone: string; baseCurrency: string }
      items: Array<{ value: MetricValue }>
    }
    expect(body.manifest.timezone).toBeTruthy()
    expect(body.items.map((item) => item.value.value)).toEqual(
      values.values.map((value) => value.value),
    )
    const denied = await get(`${base}/metric-catalog/export?days=30&ids=${ids[0]}`, member)
    expect(denied.status).toBe(403)
  })

  it('rejects bad ids and unknown metrics are reported as missing', async () => {
    expect((await get(`${base}/metric-catalog/values?ids=`)).status).toBe(400)
    expect((await get(`${base}/metric-catalog/values?ids=a%20b`)).status).toBe(400)
    const res = await get(`${base}/metric-catalog/values?ids=s.gone.order.count`)
    expect(((await res.json()) as { missing: string[] }).missing).toEqual(['s.gone.order.count'])
  })

  it('lists the rows behind a source number', async () => {
    const { metrics } = (await (await get(`${base}/metric-catalog?days=90`)).json()) as {
      metrics: CatalogMetric[]
    }
    const metric = metrics.find(
      (item) => item.family === 'source' && item.measure.startsWith('records.'),
    )!
    const res = await get(`${base}/metric-catalog/rows?days=90&id=${metric.id}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { rows: Array<{ value: number }> }
    const value = (await (
      await get(`${base}/metric-catalog/values?days=90&ids=${metric.id}`)
    ).json()) as { values: MetricValue[] }
    expect(body.rows.length).toBe(value.values[0]!.value ?? 0)
  })

  it('splits CRM period numbers by stage so the rows add up to the widget', async () => {
    for (const id of ['crm.new_deals', 'crm.won_deals', 'crm.lost_deals']) {
      const rows = (await (await get(`${base}/metric-catalog/rows?days=90&id=${id}`)).json()) as {
        rows: Array<{ value: number | null }>
      }
      const value = (await (
        await get(`${base}/metric-catalog/values?days=90&ids=${id}`)
      ).json()) as { values: MetricValue[] }
      const sum = rows.rows.reduce((total, row) => total + (row.value ?? 0), 0)
      expect(sum).toBe(value.values[0]!.value ?? 0)
    }
  })
})

describe('home boards', () => {
  const widgets = [
    { id: 'w1', metricId: 'a.verified_paid_revenue', size: 'm', view: 'number' },
    { id: 'w2', metricId: 'crm.open_deals', size: 's', view: 'number' },
  ]

  it('saves a personal board per user with optimistic versions', async () => {
    const empty = (await (await get(`${base}/metric-boards/home`)).json()) as {
      personal: unknown
      canEditCompany: boolean
    }
    expect(empty.personal).toBeNull()
    expect(empty.canEditCompany).toBe(true)
    const saved = await send(`${base}/metric-boards/home/personal`, 'PUT', { version: 0, widgets })
    expect(saved.status).toBe(200)
    const stale = await send(`${base}/metric-boards/home/personal`, 'PUT', { version: 0, widgets })
    expect(stale.status).toBe(409)
    const again = (await (await get(`${base}/metric-boards/home`)).json()) as {
      personal: { version: number; widgets: unknown[] }
    }
    expect(again.personal.version).toBe(1)
    expect(again.personal.widgets).toEqual(widgets)
    const other = (await (await get(`${base}/metric-boards/home`, member)).json()) as {
      personal: unknown
      canEditCompany: boolean
    }
    expect(other.personal).toBeNull()
    expect(other.canEditCompany).toBe(false)
  })

  it('lets only managers change the company board and validates widgets', async () => {
    const denied = await send(
      `${base}/metric-boards/home/company`,
      'PUT',
      { version: 0, widgets },
      member,
    )
    expect(denied.status).toBe(403)
    const ok = await send(`${base}/metric-boards/home/company`, 'PUT', { version: 0, widgets })
    expect(ok.status).toBe(200)
    const bad = await send(`${base}/metric-boards/home/personal`, 'PUT', {
      version: 1,
      widgets: [{ id: 'w1', metricId: 'x', size: 'huge', view: 'number' }],
    })
    expect(bad.status).toBe(400)
    const duplicate = await send(`${base}/metric-boards/home/personal`, 'PUT', {
      version: 1,
      widgets: [widgets[0], widgets[0]],
    })
    expect(duplicate.status).toBe(400)
  })
})

describe('reports', () => {
  it('creates, edits, shares and deletes reports with access rules', async () => {
    const created = await send(`${base}/metric-reports`, 'POST', {
      name: 'Продажи за месяц',
      visibility: 'personal',
      days: 30,
      widgets: [{ id: 'r1', metricId: 'crm.won_amount', size: 'w', view: 'number' }],
    })
    expect(created.status).toBe(201)
    const { report } = (await created.json()) as { report: { id: string; version: number } }
    expect((await get(`${base}/metric-reports/${report.id}`, member)).status).toBe(404)

    const memberShare = await send(
      `${base}/metric-reports`,
      'POST',
      { name: 'Общий', visibility: 'shared', widgets: [] },
      member,
    )
    expect(memberShare.status).toBe(403)

    const shared = await send(`${base}/metric-reports/${report.id}`, 'PUT', {
      version: report.version,
      visibility: 'shared',
    })
    expect(shared.status).toBe(200)
    const list = (await (await get(`${base}/metric-reports`, member)).json()) as {
      reports: Array<{ id: string; canEdit: boolean }>
    }
    expect(list.reports.find((item) => item.id === report.id)?.canEdit).toBe(false)
    const memberEdit = await send(
      `${base}/metric-reports/${report.id}`,
      'PUT',
      { version: 2, name: 'Чужой' },
      member,
    )
    expect(memberEdit.status).toBe(403)
    const conflict = await send(`${base}/metric-reports/${report.id}`, 'PUT', {
      version: 1,
      name: 'Старый',
    })
    expect(conflict.status).toBe(409)
    const removed = await ctx.app.request(`${base}/metric-reports/${report.id}`, {
      method: 'DELETE',
      headers: auth(owner),
    })
    expect(removed.status).toBe(204)
  })
})
