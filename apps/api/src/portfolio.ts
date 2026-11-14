import { workspaceRoleHasPermission, type MetricResult } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { MetricKey } from '@aera/metrics'
import { analyzeWorkspace } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { HttpError, type Env } from './http'

/**
 * Consolidated report across cabinets (feature 7): for an agency or a holding, one table with
 * the key numbers of every workspace the user can see, side by side, with totals. Money is
 * never added across currencies: totals are kept per currency. Unknown stays null, never 0.
 * Ratios (CAC, ROMI) have no total: a sum of ratios means nothing.
 */

export const PORTFOLIO_METRICS = [
  'verified_paid_revenue',
  'new_intents',
  'completed_outcomes',
  'ad_spend',
  'cac',
  'romi',
] as const satisfies readonly MetricKey[]
export type PortfolioMetric = (typeof PORTFOLIO_METRICS)[number]
const ADDITIVE = new Set<PortfolioMetric>([
  'verified_paid_revenue',
  'new_intents',
  'completed_outcomes',
  'ad_spend',
])
const MONEY = new Set<PortfolioMetric>(['verified_paid_revenue', 'ad_spend', 'cac'])
export const PORTFOLIO_LIMIT = 30
const PERIOD_DAYS = new Set([7, 30, 90])
const DAY_MS = 86_400_000

export type PortfolioCell = {
  value: number | null
  previous: number | null
  /** Change against the previous period, %; null when either side is unknown or zero. */
  changePercent: number | null
  currency: string | null
}

export type PortfolioRow = {
  workspaceId: string
  name: string
  role: string
  currency: string
  /** frozen: no paid plan; no_access: the role does not include analytics. */
  status: 'ok' | 'frozen' | 'no_access' | 'error'
  metrics: Partial<Record<PortfolioMetric, PortfolioCell>>
}

export type PortfolioTotal = {
  metric: PortfolioMetric
  currency: string | null
  value: number | null
  previous: number | null
  changePercent: number | null
  workspaces: number
}

export function changePercent(value: number | null, previous: number | null): number | null {
  if (value === null || previous === null || previous === 0) return null
  return Math.round(((value - previous) / Math.abs(previous)) * 1000) / 10
}

function cell(
  current: MetricResult | undefined,
  previous: MetricResult | undefined,
): PortfolioCell {
  const value = current && current.availability !== 'unavailable' ? current.value : null
  const before = previous && previous.availability !== 'unavailable' ? previous.value : null
  return {
    value,
    previous: before,
    changePercent: changePercent(value, before),
    currency: current?.currency ?? null,
  }
}

/** Totals for additive metrics, one per currency. A workspace with an unknown value is left out. */
export function portfolioTotals(rows: readonly PortfolioRow[]): PortfolioTotal[] {
  const totals = new Map<string, PortfolioTotal>()
  for (const row of rows) {
    if (row.status !== 'ok') continue
    for (const metric of PORTFOLIO_METRICS) {
      if (!ADDITIVE.has(metric)) continue
      const c = row.metrics[metric]
      if (!c || c.value === null) continue
      const currency = MONEY.has(metric) ? (c.currency ?? row.currency) : null
      const key = `${metric}\u0000${currency ?? ''}`
      const total = totals.get(key) ?? {
        metric,
        currency,
        value: 0,
        previous: 0,
        changePercent: null,
        workspaces: 0,
      }
      total.value = (total.value ?? 0) + c.value
      total.previous =
        c.previous === null || total.previous === null ? null : total.previous + c.previous
      total.workspaces += 1
      totals.set(key, total)
    }
  }
  return [...totals.values()].map((t) => ({
    ...t,
    changePercent: changePercent(t.value, t.previous),
  }))
}

export function registerPortfolioRoutes(
  app: Hono<Env>,
  deps: {
    tenants: TenantStore
    requireUser: (c: Context<Env>) => Promise<string>
    isFrozen?: (workspaceId: string) => Promise<boolean>
    now: () => Date
  },
) {
  app.get('/portfolio/report', async (c) => {
    const userId = await deps.requireUser(c)
    const days = Number(c.req.query('days') ?? 30)
    if (!PERIOD_DAYS.has(days))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { days: 'INVALID' })
    const only = c.req.query('workspaces')
    const wanted = only ? new Set(only.split(',').filter(Boolean)) : null
    const memberships = (await deps.tenants.listMemberships(userId))
      .filter((m) => m.status === 'active')
      .filter((m) => !wanted || wanted.has(m.workspaceId))
      .slice(0, PORTFOLIO_LIMIT)
    const now = deps.now()
    const span = days * DAY_MS
    const period = { from: new Date(now.getTime() - span).toISOString(), to: now.toISOString() }
    const comparison = {
      from: new Date(now.getTime() - 2 * span).toISOString(),
      to: period.from,
    }
    const rows: PortfolioRow[] = []
    for (const membership of memberships) {
      const repo = await deps.tenants.forWorkspace(membership.workspaceId)
      const workspace = await repo.getWorkspace()
      if ((workspace.status ?? 'active') !== 'active' || workspace.isDemo) continue
      const row: PortfolioRow = {
        workspaceId: workspace.id,
        name: workspace.name,
        role: membership.role,
        currency: workspace.baseCurrency,
        status: 'ok',
        metrics: {},
      }
      if (!workspaceRoleHasPermission(membership.role, 'analytics.read')) row.status = 'no_access'
      else if (await deps.isFrozen?.(workspace.id)) row.status = 'frozen'
      else
        try {
          const analysis = await analyzeWorkspace(repo, { period, comparison, now })
          for (const metric of PORTFOLIO_METRICS)
            row.metrics[metric] = cell(
              analysis.current.metrics[metric],
              analysis.comparison.metrics[metric],
            )
        } catch {
          row.status = 'error'
        }
      rows.push(row)
    }
    rows.sort((a, b) => a.name.localeCompare(b.name, 'ru'))
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      period,
      comparison,
      days,
      metrics: PORTFOLIO_METRICS,
      rows,
      totals: portfolioTotals(rows),
    })
  })
}
