import { randomUUID } from 'node:crypto'
import type { CrmStage, Period, WorkspacePermission, WorkspaceRole } from '@aera/domain'
import { workspaceRoleHasPermission } from '@aera/domain'
import type { WorkspaceDocument, WorkspaceRepository } from '@aera/ingestion'
import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import type { AskCrmReader } from './ask-aera-crm-facts'
import {
  loadProductFacts,
  type AskProductFactsReader,
  type ProductFacts,
} from './ask-aera-product-facts'
import { isConnectedMoysklad } from './ask-aera-product-coverage'
import { HttpError, jsonObject, type Env } from './http'
import {
  buildCatalog,
  metricRows,
  metricValues,
  type CatalogMetric,
  type ValueContext,
} from './metric-catalog'
import { parsePeriods, PeriodError } from './period'

/**
 * Metric catalog, personal/company home boards and reports (visual strategy V1–V4).
 * Boards and reports keep only placement and metric ids; numbers are always computed here.
 */

type Access = (
  c: Context<Env>,
  permission?: WorkspacePermission,
) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>

export const BOARD_COLLECTION = 'metric_board'
export const REPORT_COLLECTION = 'metric_report'
export const WIDGET_SIZES = ['s', 'm', 'l', 'w'] as const
export const WIDGET_VIEWS = ['number', 'line', 'bar', 'table'] as const
export const MAX_WIDGETS = 48
export const MAX_REPORTS = 100
const MAX_VALUE_IDS = 60
const MAX_EXPORT_IDS = 60
const WIDGET_ID = /^[A-Za-z0-9_-]{1,40}$/
const METRIC_ID = /^[A-Za-z0-9_.-]{1,200}$/
const REPORT_ID = /^rep_[A-Za-z0-9-]{8,64}$/

export type MetricWidget = {
  id: string
  metricId: string
  size: (typeof WIDGET_SIZES)[number]
  view: (typeof WIDGET_VIEWS)[number]
}

export type MetricBoard = {
  scope: 'personal' | 'company'
  version: number
  widgets: MetricWidget[]
  updatedAt: string
  updatedBy: string
}

export type MetricReport = {
  id: string
  name: string
  visibility: 'personal' | 'shared'
  ownerUserId: string
  /** Fixed period of the report; null follows the period chosen on screen. */
  days: number | null
  widgets: MetricWidget[]
  version: number
  createdAt: string
  updatedAt: string
}

function invalid(field: string, code = 'INVALID'): never {
  throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: code })
}

export function parseWidgets(value: unknown): MetricWidget[] {
  if (!Array.isArray(value) || value.length > MAX_WIDGETS) invalid('widgets')
  const ids = new Set<string>()
  return value.map((raw, index) => {
    const field = `widgets.${index}`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(field)
    const widget = raw as Record<string, unknown>
    for (const key of Object.keys(widget))
      if (!['id', 'metricId', 'size', 'view'].includes(key)) invalid(field, 'UNSUPPORTED')
    const id = widget['id']
    const metricId = widget['metricId']
    const size = widget['size']
    const view = widget['view']
    if (typeof id !== 'string' || !WIDGET_ID.test(id)) invalid(`${field}.id`)
    if (ids.has(id)) invalid(`${field}.id`, 'DUPLICATE')
    ids.add(id)
    if (typeof metricId !== 'string' || !METRIC_ID.test(metricId)) invalid(`${field}.metricId`)
    if (typeof size !== 'string' || !(WIDGET_SIZES as readonly string[]).includes(size))
      invalid(`${field}.size`)
    if (typeof view !== 'string' || !(WIDGET_VIEWS as readonly string[]).includes(view))
      invalid(`${field}.view`)
    return {
      id,
      metricId,
      size: size as MetricWidget['size'],
      view: view as MetricWidget['view'],
    }
  })
}

function parseVersion(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0) invalid('version')
  return value as number
}

function parseName(value: unknown): string {
  if (typeof value !== 'string') invalid('name')
  const name = value.replace(/\s+/g, ' ').trim()
  // eslint-disable-next-line no-control-regex
  if (name.length < 1 || name.length > 80 || /[\u0000-\u001f]/.test(name)) invalid('name')
  return name
}

const REPORT_DAYS = [7, 14, 30, 90, 180, 365]

function parseDays(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (!REPORT_DAYS.includes(value as number)) invalid('days')
  return value as number
}

function parseIds(raw: string | undefined, max: number): string[] {
  const ids = [
    ...new Set(
      (raw ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ]
  if (ids.length === 0 || ids.length > max || ids.some((id) => !METRIC_ID.test(id))) invalid('ids')
  return ids
}

function boardDocId(scope: 'personal' | 'company', userId: string): string {
  return scope === 'company' ? 'home:company' : `home:user:${userId}`
}

function asBoard(document: WorkspaceDocument | undefined): MetricBoard | null {
  return document ? (document.doc as unknown as MetricBoard) : null
}

function asReport(document: WorkspaceDocument): MetricReport {
  return document.doc as unknown as MetricReport
}

function canReadReport(report: MetricReport, userId: string): boolean {
  return report.visibility === 'shared' || report.ownerUserId === userId
}

function canEditReport(report: MetricReport, userId: string, role: WorkspaceRole): boolean {
  if (report.visibility === 'personal') return report.ownerUserId === userId
  return report.ownerUserId === userId || workspaceRoleHasPermission(role, 'analytics.views.manage')
}

export function registerMetricCatalogRoutes(
  app: Hono<Env>,
  deps: {
    access: Access
    now: () => Date
    analysisFor: (c: Context<Env>, repo: WorkspaceRepository) => Promise<WorkspaceAnalysis>
    crm?: AskCrmReader
    products?: AskProductFactsReader
  },
): void {
  const { access, now } = deps

  const periodsFor = async (c: Context<Env>, repo: WorkspaceRepository) => {
    const workspace = await repo.getWorkspace()
    try {
      return parsePeriods(c.req.query(), now(), workspace.entitlements.historyDays)
    } catch (error) {
      if (error instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw error
    }
  }

  const productFacts = async (repo: WorkspaceRepository): Promise<ProductFacts[]> => {
    if (!deps.products) return []
    const sources = (await repo.listConnections()).filter(isConnectedMoysklad).slice(0, 5)
    const facts: ProductFacts[] = []
    for (const source of sources) {
      try {
        facts.push(
          await loadProductFacts({
            reader: deps.products,
            workspaceId: repo.workspaceId,
            connectionId: source.id,
            at: now(),
          }),
        )
      } catch (error) {
        console.error(
          '[metric-catalog] product facts failed:',
          error instanceof Error ? error.name : 'unknown',
        )
      }
    }
    return facts
  }

  const crmState = async (repo: WorkspaceRepository) => {
    if (!deps.crm) return null
    const workspace = await repo.getWorkspace()
    try {
      const stages: CrmStage[] = await deps.crm.listStages(repo.workspaceId)
      const totals = await deps.crm.dealTotals(repo.workspaceId, {
        currency: workspace.baseCurrency,
      })
      return { stages, hasDeals: totals.some((row) => row.count > 0) }
    } catch (error) {
      console.error(
        '[metric-catalog] crm totals failed:',
        error instanceof Error ? error.name : 'unknown',
      )
      return null
    }
  }

  /** Everything a catalog and its values need, read once per request. */
  const contextFor = async (c: Context<Env>, repo: WorkspaceRepository) => {
    const [workspace, connections, records, analysis, crm, products, periods] = await Promise.all([
      repo.getWorkspace(),
      repo.listConnections(),
      repo.listRecords(),
      deps.analysisFor(c, repo),
      crmState(repo),
      productFacts(repo),
      periodsFor(c, repo),
    ])
    const at = now()
    const catalog = buildCatalog({
      workspace,
      connections,
      records,
      analysis,
      crm,
      products,
      now: at,
    })
    const ctx: ValueContext = {
      workspace,
      records,
      analysis,
      crm: deps.crm ?? null,
      products,
      period: periods.period,
      comparison: periods.comparison,
      now: at,
    }
    return { catalog, ctx, periods }
  }

  const pick = (catalog: CatalogMetric[], ids: string[]) => {
    const byId = new Map(catalog.map((metric) => [metric.id, metric]))
    return {
      found: ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])),
      missing: ids.filter((id) => !byId.has(id)),
    }
  }

  app.get('/workspaces/:workspaceId/metric-catalog', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const { catalog, periods } = await contextFor(c, repo)
    return c.json({ generatedAt: now().toISOString(), period: periods.period, metrics: catalog })
  })

  app.get('/workspaces/:workspaceId/metric-catalog/values', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const ids = parseIds(c.req.query('ids'), MAX_VALUE_IDS)
    const { catalog, ctx, periods } = await contextFor(c, repo)
    const { found, missing } = pick(catalog, ids)
    const values = await metricValues(ctx, found, { series: c.req.query('series') !== '0' })
    return c.json({
      period: periods.period,
      comparison: periods.comparison,
      timezone: ctx.workspace.timezone,
      metrics: found,
      values,
      missing,
    })
  })

  app.get('/workspaces/:workspaceId/metric-catalog/rows', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const [id] = parseIds(c.req.query('id'), 1)
    const { catalog, ctx, periods } = await contextFor(c, repo)
    const metric = catalog.find((item) => item.id === id)
    if (!metric) throw new HttpError(404, 'METRIC_NOT_FOUND', 'errors.notFound')
    const { rows, truncated } = await metricRows(ctx, metric)
    return c.json({ period: periods.period, metric, rows, truncated })
  })

  /** Values, daily series and rows with a manifest; the cabinet renders CSV, Excel and PDF. */
  app.get('/workspaces/:workspaceId/metric-catalog/export', async (c) => {
    const { repo } = await access(c, 'analytics.export')
    const ids = parseIds(c.req.query('ids'), MAX_EXPORT_IDS)
    const { catalog, ctx, periods } = await contextFor(c, repo)
    const { found, missing } = pick(catalog, ids)
    const values = await metricValues(ctx, found, { series: true })
    const withRows = c.req.query('rows') !== '0'
    const items = []
    for (const [index, metric] of found.entries()) {
      const rows = withRows && metric.rows ? await metricRows(ctx, metric) : null
      items.push({
        metric,
        value: values[index]!,
        rows: rows?.rows ?? null,
        rowsTruncated: rows?.truncated ?? false,
      })
    }
    const at = now().toISOString()
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'analytics_exported',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at,
      details: {
        scope: 'metric_catalog',
        metrics: found.length,
        from: periods.period.from,
        to: periods.period.to,
      },
    })
    return c.json({
      manifest: {
        workspaceName: ctx.workspace.name,
        generatedAt: at,
        period: periods.period,
        comparison: periods.comparison,
        timezone: ctx.workspace.timezone,
        baseCurrency: ctx.workspace.baseCurrency,
        moneyUnit: 'minor',
      },
      items,
      missing,
    })
  })

  // ── Home boards: personal for every member, company one edited by admins. ──

  app.get('/workspaces/:workspaceId/metric-boards/home', async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const userId = c.get('userId')
    const [personal, company] = await Promise.all([
      repo.getWorkspaceDocument(BOARD_COLLECTION, boardDocId('personal', userId)),
      repo.getWorkspaceDocument(BOARD_COLLECTION, boardDocId('company', userId)),
    ])
    return c.json({
      personal: asBoard(personal),
      company: asBoard(company),
      canEditCompany: workspaceRoleHasPermission(role, 'analytics.views.manage'),
    })
  })

  const saveBoard = async (c: Context<Env>, scope: 'personal' | 'company') => {
    const { repo } = await access(
      c,
      scope === 'company' ? 'analytics.views.manage' : 'dashboard.layout.manage',
    )
    const userId = c.get('userId')
    const body = await jsonObject(c)
    for (const key of Object.keys(body))
      if (!['version', 'widgets'].includes(key)) invalid(key, 'UNSUPPORTED')
    const version = parseVersion(body['version'])
    const widgets = parseWidgets(body['widgets'])
    const id = boardDocId(scope, userId)
    const current = asBoard(await repo.getWorkspaceDocument(BOARD_COLLECTION, id))
    if ((current?.version ?? 0) !== version)
      throw new HttpError(409, 'VERSION_CONFLICT', 'errors.conflict', undefined, undefined)
    const at = now().toISOString()
    const board: MetricBoard = {
      scope,
      version: version + 1,
      widgets,
      updatedAt: at,
      updatedBy: userId,
    }
    await repo.putWorkspaceDocument({
      workspaceId: repo.workspaceId,
      collection: BOARD_COLLECTION,
      id,
      doc: board as unknown as Record<string, unknown>,
      createdAt: at,
      updatedAt: at,
    })
    if (scope === 'company')
      await repo.appendAudit({
        id: randomUUID(),
        actorId: userId,
        action: 'metric_board_changed',
        targetType: 'workspace',
        targetId: repo.workspaceId,
        at,
        details: { scope, widgets: widgets.length },
      })
    return c.json({ board })
  }

  app.put('/workspaces/:workspaceId/metric-boards/home/personal', (c) => saveBoard(c, 'personal'))
  app.put('/workspaces/:workspaceId/metric-boards/home/company', (c) => saveBoard(c, 'company'))

  app.delete('/workspaces/:workspaceId/metric-boards/home/personal', async (c) => {
    const { repo } = await access(c, 'dashboard.layout.manage')
    await repo.deleteWorkspaceDocument(BOARD_COLLECTION, boardDocId('personal', c.get('userId')))
    return c.body(null, 204)
  })

  // ── Reports: saved sets of widgets with their own period, personal or shared. ──

  app.get('/workspaces/:workspaceId/metric-reports', async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const userId = c.get('userId')
    const reports = (await repo.listWorkspaceDocuments(REPORT_COLLECTION))
      .map(asReport)
      .filter((report) => canReadReport(report, userId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return c.json({
      reports: reports.map((report) => ({
        ...report,
        canEdit: canEditReport(report, userId, role),
      })),
      canShare: workspaceRoleHasPermission(role, 'analytics.views.manage'),
    })
  })

  app.get('/workspaces/:workspaceId/metric-reports/:reportId', async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const userId = c.get('userId')
    const id = c.req.param('reportId')
    if (!REPORT_ID.test(id)) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const document = await repo.getWorkspaceDocument(REPORT_COLLECTION, id)
    const report = document ? asReport(document) : null
    if (!report || !canReadReport(report, userId))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.json({ report: { ...report, canEdit: canEditReport(report, userId, role) } })
  })

  const writeReport = async (repo: WorkspaceRepository, report: MetricReport, actorId: string) => {
    await repo.putWorkspaceDocument({
      workspaceId: repo.workspaceId,
      collection: REPORT_COLLECTION,
      id: report.id,
      doc: report as unknown as Record<string, unknown>,
      createdAt: report.createdAt,
      updatedAt: report.updatedAt,
    })
    await repo.appendAudit({
      id: randomUUID(),
      actorId,
      action: 'metric_report_changed',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at: report.updatedAt,
      details: { report: report.id, visibility: report.visibility, widgets: report.widgets.length },
    })
  }

  const parseVisibility = (value: unknown, role: WorkspaceRole): MetricReport['visibility'] => {
    if (value !== 'personal' && value !== 'shared') invalid('visibility')
    if (value === 'shared' && !workspaceRoleHasPermission(role, 'analytics.views.manage'))
      throw new HttpError(
        403,
        'PERMISSION_DENIED',
        'errors.forbidden',
        undefined,
        'analytics.views.manage',
      )
    return value
  }

  app.post('/workspaces/:workspaceId/metric-reports', async (c) => {
    const { repo, role } = await access(c, 'dashboard.layout.manage')
    const userId = c.get('userId')
    const body = await jsonObject(c)
    for (const key of Object.keys(body))
      if (!['name', 'visibility', 'days', 'widgets'].includes(key)) invalid(key, 'UNSUPPORTED')
    const existing = await repo.listWorkspaceDocuments(REPORT_COLLECTION)
    if (existing.length >= MAX_REPORTS)
      throw new HttpError(409, 'LIMIT_REACHED', 'errors.limitReached')
    const at = now().toISOString()
    const report: MetricReport = {
      id: `rep_${randomUUID()}`,
      name: parseName(body['name']),
      visibility: parseVisibility(body['visibility'] ?? 'personal', role),
      ownerUserId: userId,
      days: parseDays(body['days']),
      widgets: parseWidgets(body['widgets'] ?? []),
      version: 1,
      createdAt: at,
      updatedAt: at,
    }
    await writeReport(repo, report, userId)
    return c.json({ report: { ...report, canEdit: true } }, 201)
  })

  app.put('/workspaces/:workspaceId/metric-reports/:reportId', async (c) => {
    const { repo, role } = await access(c, 'dashboard.layout.manage')
    const userId = c.get('userId')
    const id = c.req.param('reportId')
    if (!REPORT_ID.test(id)) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const document = await repo.getWorkspaceDocument(REPORT_COLLECTION, id)
    const current = document ? asReport(document) : null
    if (!current || !canReadReport(current, userId))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    if (!canEditReport(current, userId, role))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const body = await jsonObject(c)
    for (const key of Object.keys(body))
      if (!['name', 'visibility', 'days', 'widgets', 'version'].includes(key))
        invalid(key, 'UNSUPPORTED')
    if (parseVersion(body['version']) !== current.version)
      throw new HttpError(409, 'VERSION_CONFLICT', 'errors.conflict')
    const report: MetricReport = {
      ...current,
      name: 'name' in body ? parseName(body['name']) : current.name,
      visibility:
        'visibility' in body ? parseVisibility(body['visibility'], role) : current.visibility,
      days: 'days' in body ? parseDays(body['days']) : current.days,
      widgets: 'widgets' in body ? parseWidgets(body['widgets']) : current.widgets,
      version: current.version + 1,
      updatedAt: now().toISOString(),
    }
    await writeReport(repo, report, userId)
    return c.json({ report: { ...report, canEdit: true } })
  })

  app.delete('/workspaces/:workspaceId/metric-reports/:reportId', async (c) => {
    const { repo, role } = await access(c, 'dashboard.layout.manage')
    const userId = c.get('userId')
    const id = c.req.param('reportId')
    if (!REPORT_ID.test(id)) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const document = await repo.getWorkspaceDocument(REPORT_COLLECTION, id)
    const current = document ? asReport(document) : null
    if (!current || !canReadReport(current, userId))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    if (!canEditReport(current, userId, role))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    await repo.deleteWorkspaceDocument(REPORT_COLLECTION, id)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'metric_report_deleted',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at: now().toISOString(),
      details: { report: id },
    })
    return c.body(null, 204)
  })
}

export type { Period }
