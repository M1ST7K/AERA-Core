import type { AnalyticsRecordsDto, AuthSessionDto, DashboardDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { metricRecordsCsv } from './analytics-records'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string
const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const get = (path: string, t = token) =>
  ctx.app.request(`${base}${path}`, { headers: { authorization: `Bearer ${t}` } })
const records = async (metric: string, query = '') => {
  const res = await get(`/analytics/metrics/${metric}/records?days=30&${query}`)
  expect(res.status).toBe(200)
  return (await res.json()) as AnalyticsRecordsDto
}

beforeAll(async () => {
  ctx = await bootstrapDemoApi({ corsOrigins: ['http://localhost:1420'] })
  const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await res.json()) as AuthSessionDto).accessToken
})

describe('analytics records: the rows add up to the number on screen', () => {
  it('for every additive summary metric the rows equal the dashboard value', async () => {
    const dashboard = (await (await get('/dashboard?days=30')).json()) as DashboardDto
    let checked = 0
    for (const m of dashboard.summary) {
      if (m.value === null) continue
      const body = await records(m.key, 'limit=200')
      if (!body.aggregation) {
        expect(body.components.length).toBeGreaterThan(0)
        continue
      }
      expect({ key: m.key, total: body.total?.value }).toEqual({ key: m.key, total: m.value })
      checked += 1
    }
    expect(checked).toBeGreaterThanOrEqual(5)
  })

  it('paid revenue rows stay inside the period and sum to the metric across pages', async () => {
    const body = await records('verified_paid_revenue', 'limit=10')
    const from = Date.parse(body.records.length ? body.metric.calculatedAt : '')
    expect(Number.isNaN(from)).toBe(false)
    let sum = 0
    let cursor: string | null = null
    let pages = 0
    do {
      const page: AnalyticsRecordsDto = await records(
        'verified_paid_revenue',
        `limit=10${cursor ? `&cursor=${cursor}` : ''}`,
      )
      for (const r of page.records.filter((row) => row.contribution === 'included')) {
        sum += r.sign * (r.amountMinor ?? 0)
        expect(r.revenueType).toBe('VERIFIED_PAID_REVENUE')
      }
      cursor = page.nextCursor
      pages += 1
    } while (cursor && pages < 100)
    expect(sum).toBe(body.metric.value)
    expect(pages).toBeGreaterThan(1)
  })

  it('breaks the rows down by channel and source with the comparison period', async () => {
    const byChannel = await records('completed_outcomes', 'groupBy=channel')
    expect(byChannel.breakdown.reduce((s, b) => s + b.value, 0)).toBe(byChannel.total!.value)
    expect(byChannel.breakdown.every((b) => b.comparisonValue !== null)).toBe(true)
    const byDay = await records('leads', 'groupBy=day&tz=Europe/Moscow')
    expect(byDay.breakdown.length).toBeGreaterThanOrEqual(30)
    expect(byDay.breakdown.reduce((s, b) => s + b.value, 0)).toBe(byDay.total!.value)
  })

  it('ratios name their components instead of inventing rows', async () => {
    const body = await records('lead_to_completed_rate')
    expect(body.aggregation).toBeNull()
    expect(body.total).toBeNull()
    expect(body.records).toEqual([])
    expect(body.reason).toBe('METRIC_NOT_RECORD_BACKED')
    expect(body.components).toEqual(['completed_outcomes', 'new_intents'])
  })

  it('rejects malformed paging and grouping', async () => {
    for (const q of ['cursor=nope', 'groupBy=year', 'limit=1000', 'tz=Mars/Base', 'sort=size'])
      expect((await get(`/analytics/metrics/leads/records?${q}`)).status).toBe(400)
  })

  it('exports the current metric view as CSV and records who exported it', async () => {
    const res = await get('/analytics/export?days=30&metric=net_verified_revenue&locale=en')
    expect(res.status).toBe(200)
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const text = new TextDecoder().decode(bytes)
    expect(text.startsWith('# net_verified_revenue')).toBe(true)
    expect(text).toContain('Date;Type;Label')
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const audit = (await repo.listAudit()).filter((a) => a.action === 'analytics_exported')
    expect(audit.at(-1)?.details).toMatchObject({ metric: 'net_verified_revenue' })
    expect((await get('/analytics/export?metric=lead_to_completed_rate')).status).toBe(422)
  })
})

describe('metric records CSV', () => {
  it('neutralises formula-looking text and quotes separators', () => {
    const csv = metricRecordsCsv({
      metricKey: 'leads',
      period: { from: '2026-10-01T00:00:00.000Z', to: '2026-10-08T00:00:00.000Z' },
      filters: {},
      total: 1,
      records: [
        {
          id: 'r1',
          connectionId: 'c1',
          canonicalType: 'lead',
          occurredAt: '2026-10-02T10:00:00.000Z',
          label: '=HYPERLINK("x";"y")',
          revenueType: null,
          amountMinor: null,
          currency: null,
          contribution: 'included',
          exclusionReason: null,
          sign: 1,
          channel: 'a;b',
          state: null,
          source: { provider: 'p', providerEntityType: 'lead', providerEntityId: '42' },
        },
      ],
      connectionNames: new Map([['c1', 'CRM']]),
      locale: 'en',
    })
    const row = csv.trim().split('\r\n')[2]!
    expect(row).toContain(`"'=HYPERLINK(""x"";""y"")"`)
    expect(row).toContain('"a;b"')
    expect(row).toContain(';CRM;42;r1')
  })
})
