import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it, vi } from 'vitest'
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
  it('reads canonical records only once for values and semantic analysis', async () => {
    const original = ctx.runtime.store.forWorkspace.bind(ctx.runtime.store)
    let reads = 0
    const scoped = vi.spyOn(ctx.runtime.store, 'forWorkspace')
    scoped.mockImplementation(async (workspaceId) => {
      const repo = await original(workspaceId)
      const listRecords = repo.listRecords.bind(repo)
      return {
        ...repo,
        listRecords: async () => {
          reads += 1
          return listRecords()
        },
      }
    })
    try {
      const res = await get(`${base}/metric-catalog/values?days=30&ids=a.verified_paid_revenue,s.missing.payment.count`)
      expect(res.status).toBe(200)
      expect(reads).toBe(1)
    } finally {
      scoped.mockRestore()
    }
  })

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

describe('home widget layout', () => {
  const layout = {
    desktop: [
      { id: 'revenue', type: 'revenue', x: 0, y: 0, w: 8, h: 3 },
      { id: 'noticed', type: 'noticed', x: 8, y: 0, w: 4, h: 3 },
      {
        id: 'one',
        type: 'metric',
        x: 0,
        y: 3,
        w: 3,
        h: 1,
        settings: { metricId: 'crm.open_deals', days: '30' },
      },
    ],
    phone: [
      { id: 'revenue', type: 'revenue', size: 'full', h: 4 },
      { id: 'one', type: 'metric', size: 'small', h: 1, settings: { metricId: 'crm.open_deals' } },
    ],
  }
  const url = `${base}/metric-boards/home-layout`

  it('keeps the layout in its own document, versioned apart from the metric board', async () => {
    const empty = await (await get(url, member)).json()
    expect(empty).toEqual({ personal: null, company: null, canEditCompany: false })
    const saved = await send(`${url}/personal`, 'PUT', { version: 0, layout }, member)
    expect(saved.status).toBe(200)
    const { board } = (await saved.json()) as { board: { version: number; layout: unknown } }
    expect(board.version).toBe(1)
    expect(board.layout).toEqual(layout)
    expect((await send(`${url}/personal`, 'PUT', { version: 0, layout }, member)).status).toBe(409)
    // A layout save leaves the same user's metric board alone.
    const metricBoard = (await (await get(`${base}/metric-boards/home`, member)).json()) as {
      personal: unknown
    }
    expect(metricBoard.personal).toBeNull()
    const again = (await (await get(url, member)).json()) as {
      personal: { version: number; layout: unknown }
    }
    expect(again.personal.layout).toEqual(layout)
    // Another user's layout is separate.
    const other = (await (await get(url)).json()) as { personal: unknown; canEditCompany: boolean }
    expect(other.personal).toBeNull()
    expect(other.canEditCompany).toBe(true)
    expect((await send(`${url}/personal`, 'DELETE', undefined, member)).status).toBe(204)
    expect(((await (await get(url, member)).json()) as { personal: unknown }).personal).toBeNull()
  })

  it('lets only managers set the company default', async () => {
    expect((await send(`${url}/company`, 'PUT', { version: 0, layout }, member)).status).toBe(403)
    expect((await send(`${url}/company`, 'PUT', { version: 0, layout })).status).toBe(200)
    const read = (await (await get(url, member)).json()) as {
      company: { scope: string; layout: unknown }
    }
    expect(read.company.scope).toBe('company')
    expect(read.company.layout).toEqual(layout)
  })

  it('accepts a tablet grid and rejects overlaps, sizes off the grid and unknown fields', async () => {
    const ok = await send(`${url}/personal`, 'PUT', {
      version: 0,
      layout: { ...layout, tablet: [{ id: 'revenue', type: 'revenue', x: 0, y: 0, w: 6, h: 3 }] },
    })
    expect(ok.status).toBe(200)
    const bad = (patch: Record<string, unknown>) =>
      send(`${url}/personal`, 'PUT', { version: 1, layout: { ...layout, ...patch } })
    const item = { id: 'a', type: 'revenue', x: 0, y: 0, w: 4, h: 2 }
    for (const desktop of [
      [item, { ...item, id: 'b', x: 2 }],
      [item, { ...item, y: 2 }],
      [{ ...item, w: 13 }],
      [{ ...item, x: 10 }],
      [{ ...item, h: 7 }],
      [{ ...item, y: -1 }],
      [{ ...item, type: 'Revenue Chart' }],
      [{ ...item, value: 32_406_000 }],
      [{ ...item, settings: { metricId: 'a b' } }],
      [{ ...item, settings: { goal: 5 } }],
    ])
      expect((await bad({ desktop })).status).toBe(400)
    expect((await bad({ tablet: [{ ...item, w: 7 }] })).status).toBe(400)
    expect((await bad({ phone: [{ id: 'a', type: 'revenue', size: 'half', h: 1 }] })).status).toBe(
      400,
    )
    expect((await bad({ extra: [] })).status).toBe(400)
    expect((await send(`${url}/personal`, 'PUT', { version: 1, layout, widgets: [] })).status).toBe(
      400,
    )
    const stored = (await (await get(url)).json()) as { personal: { version: number } }
    expect(stored.personal.version).toBe(1)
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

describe('AERA 2.0 parity: filters, own period, goals, scheduled reports', () => {
  it('narrows a CRM number to one pipeline; the parts never exceed the whole', async () => {
    const catalog = (await (await get(`${base}/metric-catalog?days=90`)).json()) as {
      dimensions: { pipelines: Array<{ id: string; name: string }>; owners: string[] }
    }
    expect(Array.isArray(catalog.dimensions.pipelines)).toBe(true)
    const all = (await (
      await get(`${base}/metric-catalog/values?days=90&ids=crm.new_deals`)
    ).json()) as { values: MetricValue[] }
    let sum = 0
    for (const pipeline of catalog.dimensions.pipelines) {
      const id = `crm.new_deals@pipeline=${pipeline.id}`
      const res = await get(`${base}/metric-catalog/values?days=90&ids=${encodeURIComponent(id)}`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { values: MetricValue[]; missing: string[] }
      expect(body.missing).toEqual([])
      expect(body.values[0]!.id).toBe(id)
      sum += body.values[0]!.value ?? 0
    }
    expect(sum).toBe(all.values[0]!.value ?? 0)
    const nobody = (await (
      await get(
        `${base}/metric-catalog/values?days=90&ids=${encodeURIComponent('crm.new_deals@owner=usr_nobody')}`,
      )
    ).json()) as { values: MetricValue[] }
    expect(nobody.values[0]!.value ?? 0).toBe(0)
    // Filters exist only for CRM numbers, and odd suffixes are refused.
    const source = await get(
      `${base}/metric-catalog/values?days=90&ids=${encodeURIComponent('a.verified_paid_revenue@owner=x')}`,
    )
    expect(((await source.json()) as { missing: string[] }).missing).toHaveLength(1)
    const odd = await get(
      `${base}/metric-catalog/values?ids=${encodeURIComponent('crm.new_deals@owner=a=b')}`,
    )
    expect(((await odd.json()) as { missing: string[] }).missing).toEqual([
      'crm.new_deals@owner=a=b',
    ])
    expect(
      (await get(`${base}/metric-catalog/values?ids=${encodeURIComponent('crm.x@owner=a b')}`))
        .status,
    ).toBe(400)
  })

  it('keeps a widget period, a goal and funnel/pie views; rejects bad ones', async () => {
    const board = (await (await get(`${base}/metric-boards/home`)).json()) as {
      personal: { version: number } | null
    }
    const version = board.personal?.version ?? 0
    const ok = await send(`${base}/metric-boards/home/personal`, 'PUT', {
      version,
      widgets: [
        {
          id: 'g1',
          metricId: 'crm.won_amount',
          size: 'm',
          view: 'number',
          days: '90',
          goal: 500000,
        },
        { id: 'g2', metricId: 'crm.open_deals@pipeline=pl_x', size: 'l', view: 'funnel' },
        { id: 'g3', metricId: 'crm.new_deals', size: 's', view: 'pie' },
      ],
    })
    expect(ok.status).toBe(200)
    for (const widget of [
      { id: 'b1', metricId: 'crm.won_amount', size: 's', view: 'number', days: '2' },
      { id: 'b2', metricId: 'crm.won_amount', size: 's', view: 'number', goal: -1 },
      { id: 'b3', metricId: 'crm.won_amount', size: 's', view: 'number', goal: '5' },
    ]) {
      const bad = await send(`${base}/metric-boards/home/personal`, 'PUT', {
        version: version + 1,
        widgets: [widget],
      })
      expect(bad.status).toBe(400)
    }
  })

  it('offers saved reports as a scheduled slice and renders the same numbers', async () => {
    const created = await send(`${base}/metric-reports`, 'POST', {
      name: 'Утренний отчёт',
      visibility: 'personal',
      days: 30,
      widgets: [
        { id: 's1', metricId: 'a.verified_paid_revenue', size: 'w', view: 'number' },
        { id: 's2', metricId: 'crm.open_deals', size: 's', view: 'number' },
      ],
    })
    const { report } = (await created.json()) as { report: { id: string } }
    const slices = (await (await get(`${base}/report-slices`)).json()) as {
      items: Array<{ sliceType: string; sliceId: string; supported: boolean }>
    }
    expect(slices.items).toContainEqual(
      expect.objectContaining({ sliceType: 'metric_report', sliceId: report.id, supported: true }),
    )
    const memberSlices = (await (await get(`${base}/report-slices`, member)).json()) as {
      items: Array<{ sliceId: string }>
    }
    expect(memberSlices.items.some((item) => item.sliceId === report.id)).toBe(false)

    const { metricReportSource } = await import('./metric-catalog-routes')
    const source = metricReportSource()!
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    expect(await source.resolve(repo, report.id, 'usr_metric_member')).toBe('forbidden')
    const values = (await (
      await get(`${base}/metric-catalog/values?days=30&ids=a.verified_paid_revenue`)
    ).json()) as {
      period: { from: string; to: string }
      comparison: { from: string; to: string }
      values: MetricValue[]
    }
    const lines = await source.render(
      repo,
      report.id,
      { period: values.period, comparison: values.comparison },
      'ru',
    )
    expect(lines).toHaveLength(2)
    const rub = Math.round((values.values[0]!.value ?? 0) / 100)
    expect(lines![0]!.replace(/\D/g, '')).toContain(String(rub))
  })
})

describe('CRM report grouping', () => {
  it('splits a CRM number by owner, pipeline, stage, month and lost reason; groups add up', async () => {
    const crm = `${base}/crm`
    const pipelines = (await (await get(`${crm}/pipelines`)).json()) as {
      pipelines: Array<{ id: string; stages: Array<{ id: string; kind: string }> }>
    }
    const stages = pipelines.pipelines[0]!.stages
    const lostStage = stages.find((stage) => stage.kind === 'lost')!
    const wonStage = stages.find((stage) => stage.kind === 'won')!
    const make = async (name: string, amountMinor: number) => {
      const res = await send(`${crm}/deals`, 'POST', { name, amountMinor })
      expect(res.status).toBe(201)
      return ((await res.json()) as { record: { id: string; version: number } }).record
    }
    for (const [name, reason] of [
      ['Дорого 1', 'Дорого'],
      ['Дорого 2', 'Дорого'],
      ['Ушёл к конкуренту', 'Конкурент'],
    ] as const) {
      // The cabinet's records route takes the lost reason with the deal.
      const res = await ctx.app.request(`${base}/records/deals`, {
        method: 'POST',
        headers: {
          ...auth(owner),
          'content-type': 'application/json',
          'idempotency-key': `lost-${name.length}-${reason.length}-${Date.now()}`,
        },
        body: JSON.stringify({
          name,
          amountMinor: 100_00,
          currency: 'RUB',
          pipelineId: pipelines.pipelines[0]!.id,
          stageId: lostStage.id,
        }),
      })
      expect(res.status, await res.clone().text()).toBe(201)
      const created = (await res.json()) as { id: string; version: number }
      const patched = await send(`${base}/records/deals/${created.id}`, 'PATCH', {
        version: created.version,
        lostReason: reason,
      })
      expect(patched.status, await patched.clone().text()).toBe(200)
    }
    const won = await make('Выиграли', 500_00)
    expect(
      (
        await send(`${crm}/deals/${won.id}/stage`, 'POST', {
          stageId: wonStage.id,
          expectedVersion: won.version,
        })
      ).status,
    ).toBe(200)

    const value = async (id: string) =>
      (
        (await (await get(`${base}/metric-catalog/values?days=30&ids=${id}`)).json()) as {
          values: MetricValue[]
        }
      ).values[0]!.value ?? 0
    type Breakdown = {
      supported: boolean
      rows: Array<{ key: string | null; label: string | null; value: number | null }>
    }
    const breakdown = async (id: string, by: string) => {
      const res = await get(`${base}/metric-catalog/breakdown?days=30&id=${id}&by=${by}`)
      expect(res.status).toBe(200)
      return (await res.json()) as Breakdown
    }
    for (const id of ['crm.new_deals', 'crm.won_amount', 'crm.lost_deals', 'crm.open_deals']) {
      const total = await value(id)
      for (const by of ['owner', 'pipeline', 'stage', 'month']) {
        const result = await breakdown(id, by)
        if (id === 'crm.open_deals' && by === 'month') {
          expect(result.supported).toBe(false)
          continue
        }
        expect(result.supported).toBe(true)
        const sum = result.rows.reduce((acc, row) => acc + (row.value ?? 0), 0)
        expect(sum).toBe(total)
      }
    }
    const reasons = await breakdown('crm.lost_deals', 'lost_reason')
    expect(reasons.supported).toBe(true)
    expect(reasons.rows.find((row) => row.key === 'Дорого')?.value).toBe(2)
    expect(reasons.rows.find((row) => row.key === 'Конкурент')?.value).toBe(1)
    expect((await breakdown('crm.won_amount', 'lost_reason')).supported).toBe(false)
    expect(
      (await get(`${base}/metric-catalog/breakdown?days=30&id=crm.new_deals&by=planet`)).status,
    ).toBe(400)
    expect((await breakdown('a.verified_paid_revenue', 'owner')).supported).toBe(false)
  })

  it('cuts a period into calendar months of the workspace', async () => {
    const { periodMonths } = await import('./metric-catalog')
    const months = periodMonths(
      { from: '2026-09-15T00:00:00.000Z', to: '2026-11-13T12:00:00.000Z' },
      'Europe/Moscow',
    )
    expect(months.map((month) => month.key)).toEqual(['2026-09', '2026-10', '2026-11'])
    expect(months[1]!.from).toBe('2026-09-30T21:00:00.000Z')
    expect(months.at(-1)!.to).toBe('2026-11-13T12:00:00.000Z')
  })

  it('remembers which connections already put their numbers on the home board', async () => {
    const home = (await (await get(`${base}/metric-boards/home`)).json()) as {
      personal: { version: number } | null
    }
    const version = home.personal?.version ?? 0
    const saved = await send(`${base}/metric-boards/home/personal`, 'PUT', {
      version,
      widgets: [],
      seenConnections: ['conn_a', 'conn_b'],
    })
    expect(saved.status).toBe(200)
    // Saving without the list keeps it, so a removed block does not come back.
    const again = await send(`${base}/metric-boards/home/personal`, 'PUT', {
      version: version + 1,
      widgets: [],
    })
    const board = ((await again.json()) as { board: { seenConnections?: string[] } }).board
    expect(board.seenConnections).toEqual(['conn_a', 'conn_b'])
    const bad = await send(`${base}/metric-boards/home/personal`, 'PUT', {
      version: version + 2,
      widgets: [],
      seenConnections: ['bad id'],
    })
    expect(bad.status).toBe(400)
  })

  it('keeps a grouping on CRM widgets only', async () => {
    const home = (await (await get(`${base}/metric-boards/home`)).json()) as {
      personal: { version: number } | null
    }
    const version = home.personal?.version ?? 0
    const ok = await send(`${base}/metric-boards/home/personal`, 'PUT', {
      version,
      widgets: [{ id: 'w_rank', metricId: 'crm.won_amount', size: 'w', view: 'bar', by: 'owner' }],
    })
    expect(ok.status).toBe(200)
    expect(
      ((await ok.json()) as { board: { widgets: Array<{ by?: string }> } }).board.widgets[0]!.by,
    ).toBe('owner')
    for (const widget of [
      { id: 'w1', metricId: 'a.verified_paid_revenue', size: 'm', view: 'bar', by: 'owner' },
      { id: 'w2', metricId: 'crm.won_amount', size: 'm', view: 'bar', by: 'planet' },
    ]) {
      const res = await send(`${base}/metric-boards/home/personal`, 'PUT', {
        version: version + 1,
        widgets: [widget],
      })
      expect(res.status).toBe(400)
    }
  })
})
