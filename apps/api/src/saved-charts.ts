import { createHash, randomUUID } from 'node:crypto'
import type {
  SavedChartDataDto,
  SavedChartDto,
  SavedChartSaveDto,
  SavedChartsDto,
} from '@aera/contracts'
import {
  canonicalSavedChartSpec,
  parseSavedChartSpec,
  SAVED_CHART_LIMIT,
  SAVED_CHART_ORIGINS,
  workspaceRoleHasPermission,
  type SavedChart,
  type WorkspaceRole,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { factAggregation, isMetricKey } from '@aera/metrics'
import { analyzeWorkspace, explainMetric } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { breakdown } from './analytics-records'
import { HttpError, jsonObject, type Env } from './http'
import { parsePeriods, PeriodError } from './period'
import { metricsDto } from './present'

type Access = (
  c: Context<Env>,
  permission?: 'analytics.read',
) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>

const TITLE_MAX = 80
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f]/

/** Only additive metrics have rows to bucket; ratios are charted through their components. */
const chartable = (key: string) => isMetricKey(key) && factAggregation(key) !== null

export function savedChartSpecHash(chart: Pick<SavedChart, 'spec'>): string {
  return createHash('sha256').update(canonicalSavedChartSpec(chart.spec)).digest('hex')
}

const canRead = (chart: SavedChart, userId: string) =>
  chart.visibility === 'shared' || chart.ownerUserId === userId

function assertCanDelete(chart: SavedChart, userId: string, role: WorkspaceRole): void {
  if (chart.visibility === 'personal') {
    if (chart.ownerUserId !== userId) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return
  }
  if (chart.ownerUserId === userId) return
  if (!workspaceRoleHasPermission(role, 'analytics.views.manage'))
    throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
      permission: 'analytics.views.manage',
    })
}

async function readable(repo: WorkspaceRepository, id: string, userId: string) {
  const chart = await repo.getSavedChart(id)
  // Someone else's personal chart is indistinguishable from a missing one.
  if (!chart || !canRead(chart, userId)) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
  return chart
}

const invalid = (field: string) =>
  new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: 'INVALID' })

export function registerSavedChartRoutes(
  app: Hono<Env>,
  deps: { access: Access; now: () => Date },
): void {
  const { access, now } = deps
  const base = '/workspaces/:workspaceId/analytics/charts'

  app.get(base, async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const userId = c.get('userId')
    const charts = (await repo.listSavedCharts()).filter((chart) => canRead(chart, userId))
    return c.json<SavedChartsDto>({ charts })
  })

  app.post(base, async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const userId = c.get('userId')
    const body = await jsonObject(c)
    const title = typeof body['title'] === 'string' ? body['title'].trim() : ''
    if (!title || title.length > TITLE_MAX || CONTROL.test(title)) throw invalid('title')
    const visibility = body['visibility'] ?? 'personal'
    if (visibility !== 'personal' && visibility !== 'shared') throw invalid('visibility')
    if (visibility === 'shared' && !workspaceRoleHasPermission(role, 'analytics.views.manage'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        permission: 'analytics.views.manage',
      })
    const origin = body['origin'] ?? 'ask_aera'
    if (!(SAVED_CHART_ORIGINS as readonly unknown[]).includes(origin)) throw invalid('origin')
    const parsed = parseSavedChartSpec(body['spec'], chartable)
    if ('error' in parsed) throw invalid(`spec.${parsed.error}`)
    if (parsed.spec.filter.connectionId) {
      const connection = await repo.getConnection(parsed.spec.filter.connectionId)
      if (!connection) throw invalid('spec.filter')
    }

    const specHash = savedChartSpecHash(parsed)
    const existing = await repo.listSavedCharts()
    const same = (chart: SavedChart) =>
      chart.ownerUserId === userId && chart.visibility === visibility && chart.specHash === specHash
    const duplicate = existing.find(same)
    if (duplicate) return c.json<SavedChartSaveDto>({ chart: duplicate, created: false })
    if (existing.length >= SAVED_CHART_LIMIT)
      throw new HttpError(409, 'SAVED_CHART_LIMIT', 'errors.limitReached', {
        limit: String(SAVED_CHART_LIMIT),
      })

    const chart: SavedChart = {
      id: randomUUID(),
      workspaceId: repo.workspaceId,
      ownerUserId: userId,
      title,
      visibility,
      origin: origin as SavedChart['origin'],
      spec: parsed.spec,
      specHash,
      createdAt: now().toISOString(),
    }
    try {
      await repo.insertSavedChart(chart)
    } catch (error) {
      // A concurrent save of the same spec hit the unique index: return the winner.
      const winner = (await repo.listSavedCharts()).find(same)
      if (winner) return c.json<SavedChartSaveDto>({ chart: winner, created: false })
      throw error
    }
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'saved_chart_created',
      targetType: 'saved_chart',
      targetId: chart.id,
      at: chart.createdAt,
      // The title is user text and stays out of the audit trail.
      details: {
        visibility,
        origin: chart.origin,
        metricKey: chart.spec.metricKey,
        groupBy: chart.spec.groupBy,
        specVersion: chart.spec.specVersion,
      },
    })
    return c.json<SavedChartSaveDto>({ chart, created: true }, 201)
  })

  app.get(`${base}/:chartId`, async (c) => {
    const { repo } = await access(c, 'analytics.read')
    return c.json<SavedChartDto>(await readable(repo, c.req.param('chartId'), c.get('userId')))
  })

  app.get(`${base}/:chartId/data`, async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const chart = await readable(repo, c.req.param('chartId'), c.get('userId'))
    const { spec } = chart
    if (!isMetricKey(spec.metricKey) || !chartable(spec.metricKey))
      throw new HttpError(422, 'CHART_METRIC_UNAVAILABLE', 'errors.validation')
    const workspace = await repo.getWorkspace()
    const at = now()
    let periods: ReturnType<typeof parsePeriods>
    try {
      periods = parsePeriods(
        { days: String(spec.periodDays) },
        at,
        workspace.entitlements.historyDays,
      )
    } catch (err) {
      if (err instanceof PeriodError)
        throw new HttpError(422, 'PERIOD_OUTSIDE_HISTORY', 'errors.invalidPeriod')
      throw err
    }
    const filtered = spec.filter.connectionId !== null || spec.filter.channel !== null
    const analysis = await analyzeWorkspace(repo, {
      ...periods,
      now: at,
      ...(filtered
        ? {
            filters: {
              connectionId: spec.filter.connectionId,
              channel: spec.filter.channel,
              funnelKey: null,
              ownerId: null,
              teamId: null,
            },
          }
        : {}),
    })
    const [metric] = metricsDto(analysis, [spec.metricKey])
    if (!metric) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const current = explainMetric(spec.metricKey, analysis.current, analysis.input)
    const previous = explainMetric(spec.metricKey, analysis.comparison, analysis.input)
    const buckets =
      current.aggregation && current.total !== null
        ? breakdown({
            period: analysis.current.period,
            current: current.facts,
            comparison: previous.facts,
            aggregation: current.aggregation,
            groupBy: spec.groupBy,
            timeZone: workspace.timezone,
          })
        : []
    c.header('Cache-Control', 'no-store')
    return c.json<SavedChartDataDto>({
      chartId: chart.id,
      spec,
      metric,
      period: analysis.current.period,
      comparisonPeriod: analysis.comparison.period,
      computedAt: at.toISOString(),
      buckets,
      unknownAmountRows:
        metric.unit === 'money' ? current.facts.filter((f) => f.amountMinor === null).length : 0,
      limitations: analysis.limitations,
    })
  })

  app.delete(`${base}/:chartId`, async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const userId = c.get('userId')
    const chart = await readable(repo, c.req.param('chartId'), userId)
    assertCanDelete(chart, userId, role)
    await repo.deleteSavedChart(chart.id)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'saved_chart_deleted',
      targetType: 'saved_chart',
      targetId: chart.id,
      at: now().toISOString(),
      details: { visibility: chart.visibility },
    })
    return c.body(null, 204)
  })
}
