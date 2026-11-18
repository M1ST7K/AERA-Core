import { randomUUID } from 'node:crypto'
import type { RevenueSourcesDto } from '@aera/contracts'
import type { WorkspacePermission, WorkspaceRole } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import {
  computePaymentSources,
  paymentSourcesOf,
  resolveMainSource,
  validStoredMainSource,
} from '@aera/metrics'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { parsePeriods, PeriodError } from './period'

/**
 * The home revenue card: paid money per payment source plus one deduplicated total, and the
 * workspace's choice of which source (or all) is shown first. Only real payments count (see
 * `computePaymentSources`); expected revenue is never mixed in.
 */
export function registerRevenueSourceRoutes(
  app: Hono<Env>,
  deps: {
    access: (
      c: Context<Env>,
      permission?: WorkspacePermission,
    ) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>
    now: () => Date
  },
): void {
  const build = async (c: Context<Env>, repo: WorkspaceRepository): Promise<RevenueSourcesDto> => {
    const at = deps.now()
    const [workspace, connections, records, decisions] = await Promise.all([
      repo.getWorkspace(),
      repo.listConnections(),
      repo.listRecords(),
      repo.listPaymentDecisions(),
    ])
    let periods: ReturnType<typeof parsePeriods>
    try {
      periods = parsePeriods(c.req.query(), at, workspace.entitlements.historyDays)
    } catch (err) {
      if (err instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw err
    }
    const main = resolveMainSource(workspace.mainRevenueSource, connections)
    const result = computePaymentSources({
      baseCurrency: workspace.baseCurrency,
      connections,
      records,
      excludedPaymentIds: new Set(
        decisions.filter((d) => d.kind === 'not_customer').map((d) => d.paymentId),
      ),
      period: periods.period,
      comparison: periods.comparison,
      mainSource: main.mainSource,
    })
    return {
      currency: workspace.baseCurrency,
      period: periods.period,
      comparison: periods.comparison,
      mainSource: main.mainSource,
      mainSourceIsDefault: main.isDefault,
      ...result,
    }
  }

  app.get('/workspaces/:workspaceId/revenue-sources', async (c) => {
    const { repo } = await deps.access(c, 'analytics.read')
    return c.json<RevenueSourcesDto>(await build(c, repo))
  })

  // Owners and admins only: the choice is shared by everyone in the workspace.
  app.put('/workspaces/:workspaceId/revenue-sources/main', async (c) => {
    const { repo } = await deps.access(c, 'workspace.update')
    const body = await jsonObject(c)
    const mainSource = body['mainSource']
    if (typeof mainSource !== 'string' || mainSource.length === 0 || mainSource.length > 200)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { mainSource: 'INVALID' })
    const connections = await repo.listConnections()
    if (validStoredMainSource(mainSource, connections) === null)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        mainSource:
          paymentSourcesOf(connections).length === 0 ? 'NO_PAYMENT_SOURCES' : 'UNKNOWN_SOURCE',
      })
    const previous = (await repo.getWorkspace()).mainRevenueSource
    await repo.updateWorkspace({ mainRevenueSource: mainSource })
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'workspace_changed',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at: deps.now().toISOString(),
      details: { mainRevenueSource: mainSource, previousMainRevenueSource: previous ?? null },
    })
    return c.json<RevenueSourcesDto>(await build(c, repo))
  })
}
