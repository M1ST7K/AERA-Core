import type { Workspace } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import type { Env } from './http'
import { registerMetricCatalogRoutes } from './metric-catalog-routes'

const now = new Date('2026-11-23T08:00:00.000Z')

function fixture() {
  const workspace = {
    id: 'ws_metric_scope',
    name: 'Metric Scope',
    baseCurrency: 'RUB',
    timezone: 'UTC',
    entitlements: { historyDays: 90 },
  } as Workspace
  const repo = {
    workspaceId: workspace.id,
    getWorkspace: vi.fn(async () => workspace),
    listConnections: vi.fn(async () => []),
    listRecords: vi.fn(async () => []),
  } as unknown as WorkspaceRepository
  const analysisFor = vi.fn(async () =>
    ({ current: { metrics: {} }, comparison: { metrics: {} } }) as WorkspaceAnalysis,
  )
  const app = new Hono<Env>()
  registerMetricCatalogRoutes(app, {
    access: async () => ({ repo, role: 'owner' }),
    now: () => now,
    analysisFor,
  })
  const values = (ids: string) =>
    app.request('/workspaces/ws_metric_scope/metric-catalog/values?days=30&ids=' + ids)
  return { app, repo, analysisFor, values }
}

describe('metric catalog family-scoped reads', () => {
  it('reuses a request-local source index for export rows, without allocating for row-only requests', async () => {
    const { metricRows, metricValues } = await import('./metric-catalog')
    type ValueContext = import('./metric-catalog').ValueContext
    type CatalogMetric = import('./metric-catalog').CatalogMetric
    type CanonicalRecord = import('@aera/domain').CanonicalRecord
    let checked = 0
    const makeRecord = (connectionId: string, sessions: number, deleted = false) => ({
      connectionId,
      canonicalType: 'web_session',
      occurredAt: '2026-11-22T12:00:00.000Z',
      attributes: { displayLabel: connectionId, sessions },
      nativeStatus: null,
      get deleted() { checked += 1; return deleted },
    }) as CanonicalRecord
    const records = [
      makeRecord('source_one', 3),
      makeRecord('source_one', 5),
      makeRecord('source_other', 9),
      makeRecord('source_one', 90, true),
    ]
    const metric: CatalogMetric = {
      id: 's.source_one.web_session.count',
      family: 'source',
      measure: 'records.web_session',
      group: 'site',
      unit: 'count',
      currency: null,
      aggregation: 'count',
      periodic: true,
      connectionId: 'source_one',
      sourceName: 'Web sessions',
      providerKey: 'web',
      series: true,
      rows: true,
      availability: 'ready',
      reason: null,
      lastSyncAt: null,
      trust: 'OBSERVED',
    }
    const sessions: CatalogMetric = {
      ...metric,
      id: 's.source_one.web_session.sessions',
      measure: 'web_session.sessions',
      aggregation: 'sum',
    }
    const context: ValueContext = {
      workspace: {
        id: 'ws_metric_scope', baseCurrency: 'RUB', timezone: 'UTC',
      } as Workspace,
      records,
      analysis: null,
      crm: null,
      products: [],
      period: { from: '2026-11-22T00:00:00.000Z', to: '2026-11-23T00:00:00.000Z' },
      comparison: { from: '2026-11-21T00:00:00.000Z', to: '2026-11-22T00:00:00.000Z' },
      now,
    }
    // A single direct drill-down must preserve its O(K) heap without eagerly indexing all rows.
    expect((await metricRows(context, metric)).rows).toHaveLength(2)
    expect(context.sourceIndex).toBeUndefined()
    checked = 0
    const values = await metricValues(context, [metric, sessions], { series: true })
    expect(values.map((value) => value.value)).toEqual([2, 8])
    expect(context.sourceIndex).toBeDefined()
    expect(checked).toBe(records.length)
    const countRows = await metricRows(context, metric)
    const numericRows = await metricRows(context, sessions)
    expect(countRows.rows.map((row) => row.value)).toEqual([1, 1])
    expect(numericRows.rows.map((row) => row.value)).toEqual([3, 5])
    expect(checked).toBe(records.length)
  })

  it('loads one canonical snapshot for analysis and no extra snapshot for CRM values', async () => {
    const { repo, analysisFor, values } = fixture()
    const analysis = await values('a.verified_paid_revenue')
    expect(analysis.status).toBe(200)
    expect(analysisFor).toHaveBeenCalledOnce()
    expect(repo.listRecords).toHaveBeenCalledOnce()
    expect(repo.listConnections).not.toHaveBeenCalled()
    expect(repo.getWorkspace).toHaveBeenCalledOnce()

    const crm = await values('crm.won_amount')
    expect(crm.status).toBe(200)
    expect(analysisFor).toHaveBeenCalledOnce()
    expect(repo.listRecords).toHaveBeenCalledOnce()
    expect(repo.listConnections).not.toHaveBeenCalled()
    expect(repo.getWorkspace).toHaveBeenCalledTimes(2)
  })

  it('loads records only for source ids and retains missing-id responses', async () => {
    const { repo, analysisFor, values } = fixture()
    const response = await values('s.nonexistent.payment.count')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      missing: ['s.nonexistent.payment.count'],
    })
    expect(repo.listRecords).toHaveBeenCalledOnce()
    expect(repo.listConnections).toHaveBeenCalledOnce()
    expect(repo.getWorkspace).toHaveBeenCalledOnce()
    expect(analysisFor).not.toHaveBeenCalled()

    const product = await values('p.nonexistent.stock_units')
    expect(product.status).toBe(200)
    expect(repo.listConnections).toHaveBeenCalledTimes(2)
    expect(repo.listRecords).toHaveBeenCalledOnce()
    expect(repo.getWorkspace).toHaveBeenCalledTimes(2)
    expect(analysisFor).not.toHaveBeenCalled()
  })

  it('retains the complete context for an unfiltered catalog listing', async () => {
    const { app, repo, analysisFor } = fixture()
    const response = await app.request('/workspaces/ws_metric_scope/metric-catalog?days=30')
    expect(response.status).toBe(200)
    expect(repo.listRecords).toHaveBeenCalledOnce()
    expect(repo.listConnections).toHaveBeenCalledOnce()
    expect(analysisFor).toHaveBeenCalledOnce()
    expect(repo.getWorkspace).toHaveBeenCalledOnce()
  })
})
