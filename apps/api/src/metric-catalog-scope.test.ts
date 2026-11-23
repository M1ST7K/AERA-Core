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
