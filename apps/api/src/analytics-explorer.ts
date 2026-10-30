import { randomUUID } from 'node:crypto'
import type {
  AnalyticsAnnotationsDto,
  AnalyticsDimensionsDto,
  AnalyticsRecordsDto,
  AnalyticsViewDto,
  AnalyticsViewResponseDto,
  AnalyticsViewsDto,
} from '@aera/contracts'
import {
  emptyAnalyticsViewState,
  isValidCacChannelPlans,
  parseAnalyticsViewName,
  parseAnalyticsViewState,
  workspaceRoleHasPermission,
  type AnalyticsAnnotation,
  type AnalyticsView,
  type AnalyticsViewVisibility,
  type WorkspaceRole,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import {
  CAC_PLAN_VERSION,
  compareCacPlans,
  DEFAULT_RECONCILIATION_THRESHOLD_PERCENT,
  isMetricKey,
} from '@aera/metrics'
import {
  explainMetric,
  explainedRecord,
  analyzeWorkspace,
  crmFunnelWorkspace,
  dealForecastWorkspace,
  type AnalyticsDimensionFilter,
  type WorkspaceAnalysis,
} from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { analyticsCsv } from './analytics-export'
import { gateCacPlanComparisons } from './cac-plan-comparisons'
import {
  breakdown,
  encodeCursor,
  EXPORT_MAX_ROWS,
  metricRecordsCsv,
  parseRecordsQuery,
  sortFacts,
} from './analytics-records'
import { HttpError, jsonObject, type Env } from './http'
import { parsePeriods, PeriodError } from './period'
import { metricsDto } from './present'

const ID = /^[A-Za-z0-9_-]{1,80}$/
const FUNNEL = ['sessions', 'intents', 'committed', 'completed', 'paid'] as const

type Access = (
  c: Context<Env>,
  permission?: 'analytics.read' | 'analytics.export' | 'analytics.views.manage' | 'workspace.update',
) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>

export function parseDimensionFilter(
  query: Record<string, string | undefined>,
): AnalyticsDimensionFilter | undefined {
  const read = (key: string) => {
    const value = query[key]
    return value === undefined || value === '' ? null : value
  }
  const connectionId = read('connectionId')
  const channel = read('channel')
  const funnelKey = read('funnelKey')
  const ownerId = read('ownerId')
  const teamId = read('teamId')
  if (!connectionId && !channel && !funnelKey && !ownerId && !teamId) return undefined
  const id = (value: string | null, field: string) => {
    if (value === null) return null
    if (!ID.test(value))
      throw new HttpError(400, 'INVALID_FILTER', 'errors.invalidFilter', { field })
    return value
  }
  const label = (value: string | null, field: string) => {
    if (value === null) return null
    // eslint-disable-next-line no-control-regex
    if (value.length > 120 || /[\u0000-\u001f]/.test(value))
      throw new HttpError(400, 'INVALID_FILTER', 'errors.invalidFilter', { field })
    return value
  }
  // eslint-disable-next-line no-control-regex
  if (channel && (channel.length > 120 || /[\u0000-\u001f]/.test(channel)))
    throw new HttpError(400, 'INVALID_FILTER', 'errors.invalidFilter', { field: 'channel' })
  if (funnelKey && !(FUNNEL as readonly string[]).includes(funnelKey))
    throw new HttpError(400, 'INVALID_FILTER', 'errors.invalidFilter', { field: 'funnelKey' })
  return {
    connectionId: id(connectionId, 'connectionId'),
    channel,
    funnelKey: (funnelKey as AnalyticsDimensionFilter['funnelKey']) ?? null,
    ownerId: label(ownerId, 'ownerId'),
    teamId: label(teamId, 'teamId'),
  }
}

function rejectChartSize(value: unknown): void {
  const field = chartSizeField(value)
  if (field)
    throw new HttpError(422, 'CHART_SIZE_UNSUPPORTED', 'errors.chartSizeUnsupported', { field })
}

function chartSizeField(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = chartSizeField(item)
      if (found) return found
    }
    return null
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'w' || key === 'h' || key === 'width' || key === 'height') return key
    const found = chartSizeField(child)
    if (found) return found
  }
  return null
}

function canRead(view: AnalyticsView, userId: string): boolean {
  return view.visibility === 'shared' || view.ownerUserId === userId
}

export function registerAnalyticsExplorerRoutes(
  app: Hono<Env>,
  deps: {
    access: Access
    now: () => Date
    analysisFor: (c: Context<Env>, repo: WorkspaceRepository) => Promise<WorkspaceAnalysis>
  },
): void {
  const { access, now, analysisFor } = deps

  app.get('/workspaces/:workspaceId/analytics/dimensions', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const workspace = await repo.getWorkspace()
    let periods: { period: { from: string; to: string }; comparison: { from: string; to: string } }
    try {
      periods = parsePeriods(c.req.query(), now(), workspace.entitlements.historyDays)
    } catch (err) {
      if (err instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw err
    }
    const [connections, records, analysis] = await Promise.all([
      repo.listConnections(),
      repo.listRecords(),
      analyzeWorkspace(repo, { ...periods, now: now() }),
    ])
    const owners = new Map<string, string>()
    for (const record of records) {
      if (record.deleted || record.canonicalType !== 'staff_member') continue
      owners.set(
        record.source.providerEntityId,
        record.attributes.displayLabel ?? record.source.providerEntityId,
      )
    }
    const body: AnalyticsDimensionsDto = {
      connections: connections
        .filter((connection) => connection.health.status !== 'disconnected')
        .map((connection) => ({ id: connection.id, displayName: connection.displayName })),
      channels: [...new Set(analysis.current.sources.map((row) => row.channel))].sort(),
      owners: [...owners.entries()]
        .map(([id, label]) => ({ id, label }))
        .sort((a, b) => a.label.localeCompare(b.label)),
      funnel: FUNNEL.map((key) => ({ key })),
      team: { available: false, reason: 'TEAM_DIMENSION_ABSENT' },
    }
    return c.json(body)
  })

  app.get('/workspaces/:workspaceId/analytics/crm-funnel', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const workspace = await repo.getWorkspace()
    let periods: { period: { from: string; to: string }; comparison: { from: string; to: string } }
    try {
      periods = parsePeriods(c.req.query(), now(), workspace.entitlements.historyDays)
    } catch (err) {
      if (err instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw err
    }
    return c.json(await crmFunnelWorkspace(repo, { ...periods, now: now() }))
  })

  app.get('/workspaces/:workspaceId/analytics/deal-forecast', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    return c.json(await dealForecastWorkspace(repo, { now: now() }))
  })

  const cacPlanResponse = async (c: Context<Env>, repo: WorkspaceRepository) => {
    const analysis = await analysisFor(c, repo)
    const plans = Object.fromEntries(
      Object.entries(analysis.workspace.cacChannelPlans ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    )
    const thresholdPercent =
      analysis.workspace.reconciliationThresholdPercent ?? DEFAULT_RECONCILIATION_THRESHOLD_PERCENT
    const comparisons = gateCacPlanComparisons(
      compareCacPlans(analysis.current.cac, plans, thresholdPercent),
      analysis.current.metrics.cac.availability,
      analysis.current.metrics.sessions.availability,
    )
    return {
      version: CAC_PLAN_VERSION,
      period: analysis.current.period,
      currency: analysis.workspace.baseCurrency,
      thresholdPercent,
      plans,
      comparisons,
      ...(analysis.limitations.length > 0 ? { limitations: analysis.limitations } : {}),
    }
  }

  app.get('/workspaces/:workspaceId/analytics/cac-plan', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    return c.json(await cacPlanResponse(c, repo))
  })

  app.put('/workspaces/:workspaceId/analytics/cac-plan', async (c) => {
    const { repo } = await access(c, 'workspace.update')
    const body = await jsonObject(c)
    const plans = body['plans']
    if (!isValidCacChannelPlans(plans))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { plans: 'INVALID' })
    const sorted = Object.fromEntries(Object.entries(plans).sort(([a], [b]) => a.localeCompare(b)))
    await repo.updateWorkspace({ cacChannelPlans: sorted })
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'workspace_changed',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at: now().toISOString(),
      details: { cacPlanChannels: Object.keys(sorted).length },
    })
    return c.json(await cacPlanResponse(c, repo))
  })

  app.get('/workspaces/:workspaceId/analytics/views', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const userId = c.get('userId')
    const views = (await repo.listAnalyticsViews()).filter((view) => canRead(view, userId))
    return c.json<AnalyticsViewsDto>({ views })
  })

  app.get('/workspaces/:workspaceId/analytics/views/default', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const userId = c.get('userId')
    const views = (await repo.listAnalyticsViews()).filter((view) => canRead(view, userId))
    const personal = views.find(
      (view) => view.visibility === 'personal' && view.ownerUserId === userId && view.isDefault,
    )
    const shared = views.find((view) => view.visibility === 'shared' && view.isDefault)
    return c.json<AnalyticsViewResponseDto>({ view: personal ?? shared ?? null })
  })

  app.post('/workspaces/:workspaceId/analytics/views', async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const body = await jsonObject(c)
    rejectChartSize(body)
    const view = await buildView(c, repo, role, body, null)
    const saved = await repo.insertAnalyticsView(view)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'analytics_view_created',
      targetType: 'analytics_view',
      targetId: saved.id,
      at: now().toISOString(),
      details: { visibility: saved.visibility, isDefault: saved.isDefault },
    })
    return c.json<AnalyticsViewDto>(saved, 201)
  })

  app.patch('/workspaces/:workspaceId/analytics/views/:viewId', async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const existing = await readableView(repo, c.req.param('viewId'), c.get('userId'))
    assertCanWrite(existing, c.get('userId'), role)
    const body = await jsonObject(c)
    rejectChartSize(body)
    const version = body['version']
    if (typeof version !== 'number' || !Number.isInteger(version))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { version: 'REQUIRED' })
    const next = await buildView(
      c,
      repo,
      role,
      { ...existing, ...body, state: body['state'] ?? existing.state },
      existing,
    )
    const saved = await repo.replaceAnalyticsView(
      {
        ...next,
        id: existing.id,
        ownerUserId: existing.ownerUserId,
        createdAt: existing.createdAt,
      },
      version,
    )
    if (saved === 'missing') throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    if (saved === 'conflict') throw new HttpError(409, 'VERSION_CONFLICT', 'errors.versionConflict')
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'analytics_view_updated',
      targetType: 'analytics_view',
      targetId: saved.id,
      at: now().toISOString(),
      details: { version: saved.version, visibility: saved.visibility, isDefault: saved.isDefault },
    })
    return c.json<AnalyticsViewDto>(saved)
  })

  app.delete('/workspaces/:workspaceId/analytics/views/:viewId', async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const existing = await readableView(repo, c.req.param('viewId'), c.get('userId'))
    assertCanWrite(existing, c.get('userId'), role)
    await repo.deleteAnalyticsView(existing.id)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'analytics_view_deleted',
      targetType: 'analytics_view',
      targetId: existing.id,
      at: now().toISOString(),
      details: { visibility: existing.visibility },
    })
    return c.body(null, 204)
  })

  app.get('/workspaces/:workspaceId/analytics/views/:viewId', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const view = await readableView(repo, c.req.param('viewId'), c.get('userId'))
    return c.json<AnalyticsViewDto>(view)
  })

  app.get('/workspaces/:workspaceId/analytics/annotations', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const workspace = await repo.getWorkspace()
    let period: { from: string; to: string }
    try {
      period = parsePeriods(c.req.query(), now(), workspace.entitlements.historyDays).period
    } catch (err) {
      if (err instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw err
    }
    const annotations = (await repo.listAnalyticsAnnotations()).filter(
      (annotation) => annotation.periodFrom < period.to && annotation.periodTo > period.from,
    )
    return c.json<AnalyticsAnnotationsDto>({ annotations })
  })

  app.post('/workspaces/:workspaceId/analytics/annotations', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const body = await jsonObject(c)
    const annotation = parseAnnotation(body, repo.workspaceId, c.get('userId'), now().toISOString())
    await repo.insertAnalyticsAnnotation(annotation)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'analytics_annotation_created',
      targetType: 'analytics_annotation',
      targetId: annotation.id,
      at: annotation.createdAt,
      details: { metricKey: annotation.metricKey },
    })
    return c.json<AnalyticsAnnotation>(annotation, 201)
  })

  app.delete('/workspaces/:workspaceId/analytics/annotations/:annotationId', async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const annotations = await repo.listAnalyticsAnnotations()
    const annotation = annotations.find((item) => item.id === c.req.param('annotationId'))
    if (!annotation) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    if (
      annotation.authorUserId !== c.get('userId') &&
      !workspaceRoleHasPermission(role, 'analytics.views.manage')
    ) {
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        permission: 'analytics.views.manage',
      })
    }
    await repo.deleteAnalyticsAnnotation(annotation.id)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'analytics_annotation_deleted',
      targetType: 'analytics_annotation',
      targetId: annotation.id,
      at: now().toISOString(),
      details: { metricKey: annotation.metricKey },
    })
    return c.body(null, 204)
  })

  app.get('/workspaces/:workspaceId/analytics/metrics/:metricKey/records', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const metricKey = c.req.param('metricKey')
    if (!isMetricKey(metricKey))
      throw new HttpError(400, 'INVALID_METRIC', 'errors.invalidMetric', { metricKey: 'UNKNOWN' })
    const q = parseRecordsQuery(c.req.query())
    const analysis = await analysisFor(c, repo)
    const [metric] = metricsDto(analysis, [metricKey])
    if (!metric) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const explanation = explainMetric(metricKey, analysis.current, analysis.input)
    const previous = explainMetric(metricKey, analysis.comparison, analysis.input)
    const currency = analysis.workspace.baseCurrency
    const revenueType = metric.revenueType ?? null
    const included = sortFacts(explanation.facts, q.sort)
    const excluded = explanation.records.filter((r) => r.contribution === 'excluded')
    const page = included.slice(q.offset, q.offset + q.limit)
    const more = q.offset + q.limit < included.length
    const records = [
      ...page.map((f) => explainedRecord(f, revenueType, currency)),
      // Rows left out are shown once, on the first page, after the rows that count.
      ...(q.offset === 0 ? excluded : []),
    ]
    const body: AnalyticsRecordsDto = {
      metric,
      calculationVersion: metric.calculationVersion,
      records,
      truncated: more,
      reason: explanation.reason ?? (more ? 'ROW_CAP' : null),
      limitations: analysis.limitations,
      aggregation: explanation.aggregation,
      components: explanation.components,
      total:
        explanation.aggregation && explanation.total !== null
          ? {
              value: explanation.total,
              comparisonValue: previous.total,
              rows: explanation.facts.length,
              unknownAmountRows:
                metric.unit === 'money'
                  ? explanation.facts.filter((f) => f.amountMinor === null).length
                  : 0,
              excludedRows: excluded.length,
            }
          : null,
      groupBy: q.groupBy,
      sort: q.sort,
      breakdown:
        explanation.aggregation && explanation.total !== null
          ? breakdown({
              period: analysis.current.period,
              current: explanation.facts,
              comparison: previous.facts,
              aggregation: explanation.aggregation,
              groupBy: q.groupBy,
              timeZone: q.timeZone,
            })
          : [],
      nextCursor: more ? encodeCursor(q.offset + q.limit) : null,
    }
    c.header('Cache-Control', 'no-store')
    return c.json(body)
  })

  // Plan gating is not applied here: no plan sets `exportEnabled`, so the gate refused every
  // workspace. The permission and the audit entry are the controls.
  app.get('/workspaces/:workspaceId/analytics/export', async (c) => {
    const { repo } = await access(c, 'analytics.export')
    const analysis = await analysisFor(c, repo)
    const metricKey = c.req.query('metric')
    const at = now().toISOString()
    if (metricKey !== undefined && metricKey !== '') {
      // The current view: one metric's records with the same filters as the screen.
      if (!isMetricKey(metricKey))
        throw new HttpError(400, 'INVALID_METRIC', 'errors.invalidMetric', { metricKey: 'UNKNOWN' })
      const explanation = explainMetric(metricKey, analysis.current, analysis.input)
      if (!explanation.aggregation)
        throw new HttpError(422, 'METRIC_NOT_RECORD_BACKED', 'errors.metricNotRecordBacked')
      if (explanation.records.length > EXPORT_MAX_ROWS)
        throw new HttpError(413, 'EXPORT_TOO_LARGE', 'errors.exportTooLarge')
      const filters = parseDimensionFilter(c.req.query())
      const csv = metricRecordsCsv({
        metricKey,
        period: analysis.current.period,
        filters: { ...(filters ?? {}) },
        total: explanation.total,
        records: explanation.records,
        connectionNames: new Map(analysis.connections.map((conn) => [conn.id, conn.displayName])),
        locale: c.req.query('locale') === 'en' ? 'en' : 'ru',
      })
      await repo.appendAudit({
        id: randomUUID(),
        actorId: c.get('userId'),
        action: 'analytics_exported',
        targetType: 'workspace',
        targetId: repo.workspaceId,
        at,
        details: {
          metric: metricKey,
          from: analysis.current.period.from,
          to: analysis.current.period.to,
          rows: explanation.records.length,
          filters: JSON.stringify(filters ?? {}),
        },
      })
      return c.body(csv, 200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="aera-${metricKey}-${analysis.current.period.to.slice(0, 10)}.csv"`,
        'cache-control': 'no-store',
      })
    }
    const records = (
      [
        'verified_paid_revenue',
        'refunded_revenue',
        'expected_revenue',
        'committed_revenue',
      ] as const
    ).flatMap((key) => explainMetric(key, analysis.current, analysis.input).records)
    const csv = analyticsCsv({
      analysis: analysis.current,
      comparison: analysis.comparison,
      limitations: analysis.limitations,
      records,
    })
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'analytics_exported',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at,
      details: {
        rows: records.length,
        limitations: analysis.limitations.map((item) => item.code).join(',') || null,
      },
    })
    return c.body(csv, 200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="aera-analytics.csv"',
      'cache-control': 'no-store',
    })
  })
}

async function readableView(
  repo: WorkspaceRepository,
  id: string,
  userId: string,
): Promise<AnalyticsView> {
  const view = await repo.getAnalyticsView(id)
  if (!view || !canRead(view, userId)) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
  return view
}

function assertCanWrite(view: AnalyticsView, userId: string, role: WorkspaceRole): void {
  if (view.visibility === 'personal') {
    if (view.ownerUserId !== userId) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return
  }
  if (!workspaceRoleHasPermission(role, 'analytics.views.manage')) {
    throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
      permission: 'analytics.views.manage',
    })
  }
}

async function buildView(
  c: Context<Env>,
  repo: WorkspaceRepository,
  role: WorkspaceRole,
  body: Record<string, unknown>,
  existing: AnalyticsView | null,
): Promise<AnalyticsView> {
  const name = parseAnalyticsViewName(body['name'] ?? existing?.name)
  if (!name) throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { name: 'INVALID' })
  const visibility = (body['visibility'] ?? existing?.visibility) as unknown
  if (visibility !== 'personal' && visibility !== 'shared')
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { visibility: 'INVALID' })
  if (visibility === 'shared' && !workspaceRoleHasPermission(role, 'analytics.views.manage')) {
    throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
      permission: 'analytics.views.manage',
    })
  }
  const isDefault = body['isDefault'] ?? existing?.isDefault ?? false
  if (typeof isDefault !== 'boolean')
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { isDefault: 'INVALID' })
  if (
    visibility === 'shared' &&
    isDefault &&
    !workspaceRoleHasPermission(role, 'analytics.views.manage')
  ) {
    throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
      permission: 'analytics.views.manage',
    })
  }
  const state = parseAnalyticsViewState(
    body['state'] ?? existing?.state ?? emptyAnalyticsViewState(),
  )
  if (!state)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { state: 'INVALID' })
  const at = new Date().toISOString()
  return {
    id: existing?.id ?? `view_${randomUUID()}`,
    workspaceId: repo.workspaceId,
    ownerUserId: existing?.ownerUserId ?? c.get('userId'),
    name,
    visibility: visibility as AnalyticsViewVisibility,
    isDefault,
    version: existing?.version ?? 1,
    state,
    createdAt: existing?.createdAt ?? at,
    updatedAt: at,
  }
}

function parseAnnotation(
  body: Record<string, unknown>,
  workspaceId: string,
  authorUserId: string,
  createdAt: string,
): AnalyticsAnnotation {
  const text = body['body']
  if (typeof text !== 'string' || text.trim().length === 0 || text.trim().length > 500)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { body: 'INVALID' })
  const periodFrom = utc(body['periodFrom'], 'periodFrom')
  const periodTo = utc(body['periodTo'], 'periodTo')
  if (periodFrom >= periodTo)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { periodTo: 'BEFORE_FROM' })
  const metricKey = body['metricKey'] ?? null
  if (metricKey !== null && (typeof metricKey !== 'string' || !isMetricKey(metricKey)))
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { metricKey: 'UNKNOWN' })
  return {
    id: `ann_${randomUUID()}`,
    workspaceId,
    authorUserId,
    metricKey,
    periodFrom,
    periodTo,
    body: text.trim(),
    createdAt,
  }
}

function utc(value: unknown, field: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value)))
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: 'INVALID' })
  const date = new Date(value)
  if (date.toISOString() !== value && !value.endsWith('Z') && !/[+-]\d{2}:\d{2}$/.test(value))
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: 'INVALID' })
  return date.toISOString()
}
