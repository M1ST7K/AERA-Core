import type { AuthSessionDto } from '@aera/contracts'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { changePercent, portfolioTotals, type PortfolioRow } from './portfolio'

const row = (patch: Partial<PortfolioRow>): PortfolioRow => ({
  workspaceId: 'ws',
  name: 'A',
  role: 'owner',
  currency: 'RUB',
  status: 'ok',
  metrics: {},
  ...patch,
})
const money = (value: number | null, previous: number | null, currency = 'RUB') => ({
  value,
  previous,
  changePercent: changePercent(value, previous),
  currency,
})

describe('portfolio totals', () => {
  it('adds money only within one currency and leaves ratios out', () => {
    const totals = portfolioTotals([
      row({ metrics: { verified_paid_revenue: money(100, 50), cac: money(10, 5) } }),
      row({ workspaceId: 'b', metrics: { verified_paid_revenue: money(200, 100) } }),
      row({
        workspaceId: 'c',
        currency: 'USD',
        metrics: { verified_paid_revenue: money(7, null, 'USD') },
      }),
      row({
        workspaceId: 'd',
        status: 'frozen',
        metrics: { verified_paid_revenue: money(999, 1) },
      }),
    ])
    expect(totals).toEqual([
      {
        metric: 'verified_paid_revenue',
        currency: 'RUB',
        value: 300,
        previous: 150,
        changePercent: 100,
        workspaces: 2,
      },
      {
        metric: 'verified_paid_revenue',
        currency: 'USD',
        value: 7,
        previous: null,
        changePercent: null,
        workspaces: 1,
      },
    ])
  })

  it('keeps unknown as null, never 0', () => {
    expect(changePercent(null, 5)).toBeNull()
    expect(changePercent(5, 0)).toBeNull()
    expect(portfolioTotals([row({ metrics: { new_intents: money(null, null) } })])).toEqual([])
  })
})

describe('portfolio API', () => {
  let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let token: string
  beforeAll(async () => {
    ctx = await bootstrapDemoApi()
    const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    token = ((await res.json()) as AuthSessionDto).accessToken
  })

  it('needs a signed-in user and checks the period', async () => {
    expect((await ctx.app.request('/v1/portfolio/report')).status).toBe(401)
    const bad = await ctx.app.request('/v1/portfolio/report?days=5', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(bad.status).toBe(422)
    const ok = await ctx.app.request('/v1/portfolio/report?days=30', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { rows: PortfolioRow[]; days: number }
    expect(body.days).toBe(30)
    expect(Array.isArray(body.rows)).toBe(true)
  })
})
