import { randomUUID } from 'node:crypto'
import type {
  CanonicalRecord,
  CrmStage,
  Period,
  Workspace,
  WorkspacePermission,
  WorkspaceRole,
} from '@aera/domain'
import { workspaceRoleHasPermission } from '@aera/domain'
import type { WorkspaceDocument, WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace, type WorkspaceAnalysis } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import type { AskCrmReader } from './ask-aera-crm-facts'
import {
  loadProductFacts,
  type AskProductFactsReader,
  type ProductFacts,
} from './ask-aera-product-facts'
import { isConnectedMoysklad } from './ask-aera-product-coverage'
import { HttpError, jsonObject, type Env } from './http'
import { reportMetricLine } from './metric-report-text'
import {
  BREAKDOWN_DIMENSIONS,
  buildCatalog,
  metricBreakdown,
  metricRows,
  metricValues,
  resolveMetrics,
  type BreakdownDimension,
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
export const WIDGET_VIEWS = ['number', 'line', 'bar', 'table', 'funnel', 'pie'] as const
/** A widget may keep its own period instead of the one chosen on screen. */
export const WIDGET_DAYS = ['1', '7', '30', '90', '365'] as const
const MAX_GOAL = 1e15
export const MAX_WIDGETS = 48
export const MAX_REPORTS = 100
const MAX_VALUE_IDS = 60
const MAX_EXPORT_IDS = 60
const WIDGET_ID = /^[A-Za-z0-9_-]{1,40}$/
/** Catalog id, optionally with a CRM filter suffix: `crm.won_amount@pipeline=pl_1;owner=usr_2`. */
const METRIC_ID = /^[A-Za-z0-9_.-]{1,200}(@[A-Za-z0-9_=;-]{1,200})?$/
const REPORT_ID = /^rep_[A-Za-z0-9-]{8,64}$/

export type MetricWidget = {
  id: string
  metricId: string
  size: (typeof WIDGET_SIZES)[number]
  view: (typeof WIDGET_VIEWS)[number]
  /** Own period in days; absent = the period chosen on screen. */
  days?: (typeof WIDGET_DAYS)[number]
  /** Goal for the period in the metric's unit (money in minor units); absent = no goal. */
  goal?: number
  /** CRM numbers only: shown split by owner, pipeline, stage, month or lost reason. */
  by?: BreakdownDimension
}

export type MetricBoard = {
  scope: 'personal' | 'company'
  version: number
  widgets: MetricWidget[]
  /**
   * Connections whose key numbers were already put on this board. A new connection adds its
   * blocks once; a block the user removed does not come back.
   */
  seenConnections?: string[]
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

const CONNECTION_ID = /^[A-Za-z0-9_.:-]{1,120}$/

export function parseSeenConnections(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 200) invalid('seenConnections')
  const out = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !CONNECTION_ID.test(item)) invalid('seenConnections')
    out.add(item)
  }
  return [...out]
}

export function parseWidgets(value: unknown): MetricWidget[] {
  if (!Array.isArray(value) || value.length > MAX_WIDGETS) invalid('widgets')
  const ids = new Set<string>()
  return value.map((raw, index) => {
    const field = `widgets.${index}`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(field)
    const widget = raw as Record<string, unknown>
    for (const key of Object.keys(widget))
      if (!['id', 'metricId', 'size', 'view', 'days', 'goal', 'by'].includes(key))
        invalid(field, 'UNSUPPORTED')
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
    const days = widget['days']
    const goal = widget['goal']
    if (
      days !== undefined &&
      (typeof days !== 'string' || !(WIDGET_DAYS as readonly string[]).includes(days))
    )
      invalid(`${field}.days`)
    if (
      goal !== undefined &&
      (typeof goal !== 'number' || !Number.isFinite(goal) || goal <= 0 || goal > MAX_GOAL)
    )
      invalid(`${field}.goal`)
    const by = widget['by']
    if (
      by !== undefined &&
      (typeof by !== 'string' ||
        !(BREAKDOWN_DIMENSIONS as readonly string[]).includes(by) ||
        !metricId.startsWith('crm.'))
    )
      invalid(`${field}.by`)
    return {
      id,
      metricId,
      size: size as MetricWidget['size'],
      view: view as MetricWidget['view'],
      ...(days !== undefined ? { days: days as NonNullable<MetricWidget['days']> } : {}),
      ...(goal !== undefined ? { goal: goal as number } : {}),
      ...(by !== undefined ? { by: by as BreakdownDimension } : {}),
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

// ── Home widget layout: where each Home widget sits, per device class. ──
// A separate document from the metric board above (its own version), so the two editors never
// conflict. It stores placement and widget settings only, never a business number.

/** Columns of the desktop (12) and tablet (6) grids; the phone is an ordered list. */
export const LAYOUT_COLUMNS = { desktop: 12, tablet: 6 } as const
export const MAX_LAYOUT_WIDGETS = 40
export const MAX_LAYOUT_ROWS = 6
const MAX_LAYOUT_Y = 255
const MAX_LAYOUT_SETTINGS = 4
/** Widget types are owned by the cabinet registry; Core only checks the shape. */
const LAYOUT_TYPE = /^[a-z][a-z0-9-]{0,39}$/
const SETTING_KEY = /^[a-z][A-Za-z0-9]{0,31}$/
/** Identifiers and enum values only (a metric id, a period): no prose. */
const SETTING_VALUE = /^[A-Za-z0-9_.:@=;-]{1,200}$/

export type LayoutSettings = Record<string, string | boolean>
export type GridLayoutItem = {
  id: string
  type: string
  x: number
  y: number
  w: number
  h: number
  settings?: LayoutSettings
}
export type PhoneLayoutItem = {
  id: string
  type: string
  size: 'small' | 'full'
  h: number
  settings?: LayoutSettings
}
export type HomeLayout = {
  desktop: GridLayoutItem[]
  /** Absent: the tablet grid is derived from the desktop one. */
  tablet?: GridLayoutItem[]
  phone: PhoneLayoutItem[]
}
export type HomeLayoutBoard = {
  scope: 'personal' | 'company'
  version: number
  layout: HomeLayout
  updatedAt: string
  updatedBy: string
}

function layoutDocId(scope: 'personal' | 'company', userId: string): string {
  return scope === 'company' ? 'home-layout:company' : `home-layout:user:${userId}`
}

function asLayoutBoard(document: WorkspaceDocument | undefined): HomeLayoutBoard | null {
  return document ? (document.doc as unknown as HomeLayoutBoard) : null
}

const layoutInt = (value: unknown, min: number, max: number) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max

function parseLayoutSettings(value: unknown, field: string): LayoutSettings | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field)
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > MAX_LAYOUT_SETTINGS) invalid(field)
  const out: LayoutSettings = {}
  for (const [key, item] of entries) {
    if (!SETTING_KEY.test(key)) invalid(`${field}.${key}`, 'UNSUPPORTED')
    if (typeof item === 'boolean') out[key] = item
    else if (typeof item === 'string' && SETTING_VALUE.test(item)) out[key] = item
    else invalid(`${field}.${key}`)
  }
  return out
}

function layoutBase(raw: unknown, field: string, keys: readonly string[], ids: Set<string>) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(field)
  const item = raw as Record<string, unknown>
  for (const key of Object.keys(item)) if (!keys.includes(key)) invalid(field, 'UNSUPPORTED')
  const id = item['id']
  const type = item['type']
  if (typeof id !== 'string' || !WIDGET_ID.test(id)) invalid(`${field}.id`)
  if (ids.has(id)) invalid(`${field}.id`, 'DUPLICATE')
  ids.add(id)
  if (typeof type !== 'string' || !LAYOUT_TYPE.test(type)) invalid(`${field}.type`)
  const settings = parseLayoutSettings(item['settings'], `${field}.settings`)
  return { item, id, type, settings }
}

function parseGridItems(value: unknown, field: string, columns: number): GridLayoutItem[] {
  if (!Array.isArray(value) || value.length > MAX_LAYOUT_WIDGETS) invalid(field)
  const ids = new Set<string>()
  const items = value.map((raw, index): GridLayoutItem => {
    const at = `${field}.${index}`
    const { item, id, type, settings } = layoutBase(
      raw,
      at,
      ['id', 'type', 'x', 'y', 'w', 'h', 'settings'],
      ids,
    )
    const { x, y, w, h } = item
    if (!layoutInt(w, 1, columns)) invalid(`${at}.w`)
    if (!layoutInt(x, 0, columns - (w as number))) invalid(`${at}.x`)
    if (!layoutInt(y, 0, MAX_LAYOUT_Y)) invalid(`${at}.y`)
    if (!layoutInt(h, 1, MAX_LAYOUT_ROWS)) invalid(`${at}.h`)
    return {
      id,
      type,
      x: x as number,
      y: y as number,
      w: w as number,
      h: h as number,
      ...(settings ? { settings } : {}),
    }
  })
  // Widgets never overlap: the cabinet reflows them, Core refuses a layout that does not.
  for (const [index, a] of items.entries())
    for (const b of items.slice(index + 1))
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)
        invalid(`${field}.${index}`, 'OVERLAP')
  return items
}

function parsePhoneItems(value: unknown, field: string): PhoneLayoutItem[] {
  if (!Array.isArray(value) || value.length > MAX_LAYOUT_WIDGETS) invalid(field)
  const ids = new Set<string>()
  return value.map((raw, index): PhoneLayoutItem => {
    const at = `${field}.${index}`
    const { item, id, type, settings } = layoutBase(
      raw,
      at,
      ['id', 'type', 'size', 'h', 'settings'],
      ids,
    )
    const size = item['size']
    if (size !== 'small' && size !== 'full') invalid(`${at}.size`)
    if (!layoutInt(item['h'], 1, MAX_LAYOUT_ROWS)) invalid(`${at}.h`)
    return { id, type, size, h: item['h'] as number, ...(settings ? { settings } : {}) }
  })
}

export function parseHomeLayout(value: unknown): HomeLayout {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('layout')
  const layout = value as Record<string, unknown>
  for (const key of Object.keys(layout))
    if (!['desktop', 'tablet', 'phone'].includes(key)) invalid(`layout.${key}`, 'UNSUPPORTED')
  return {
    desktop: parseGridItems(layout['desktop'], 'layout.desktop', LAYOUT_COLUMNS.desktop),
    ...(layout['tablet'] !== undefined
      ? { tablet: parseGridItems(layout['tablet'], 'layout.tablet', LAYOUT_COLUMNS.tablet) }
      : {}),
    phone: parsePhoneItems(layout['phone'], 'layout.phone'),
  }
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

/** How report subscriptions read a saved metric report; set when the routes are registered. */
export type MetricReportSource = {
  resolve(
    repo: WorkspaceRepository,
    reportId: string,
    viewerUserId: string,
  ): Promise<{ name: string; days: number | null } | 'deleted' | 'forbidden'>
  render(
    repo: WorkspaceRepository,
    reportId: string,
    periods: { period: Period; comparison: Period },
    lang: 'ru' | 'en',
  ): Promise<string[] | null>
}

let configuredMetricReportSource: MetricReportSource | undefined

export function metricReportSource(): MetricReportSource | undefined {
  return configuredMetricReportSource
}

export function registerMetricCatalogRoutes(
  app: Hono<Env>,
  deps: {
    access: Access
    now: () => Date
    analysisFor: (
      c: Context<Env>,
      repo: WorkspaceRepository,
      records?: CanonicalRecord[],
    ) => Promise<WorkspaceAnalysis>
    crm?: AskCrmReader
    products?: AskProductFactsReader
  },
): void {
  const { access, now } = deps

  const periodsFor = (c: Context<Env>, workspace: Workspace) => {
    try {
      return parsePeriods(c.req.query(), now(), workspace.entitlements.historyDays)
    } catch (error) {
      if (error instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw error
    }
  }

  const productFacts = async (
    repo: WorkspaceRepository,
    connections: Awaited<ReturnType<WorkspaceRepository['listConnections']>>,
  ): Promise<ProductFacts[]> => {
    if (!deps.products) return []
    const sources = connections.filter(isConnectedMoysklad).slice(0, 5)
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

  const crmState = async (repo: WorkspaceRepository, workspace: Workspace) => {
    if (!deps.crm) return null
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

  /** A requested metric depends only on its own family; the full catalog still loads all. */
  const contextFor = async (
    c: Context<Env>,
    repo: WorkspaceRepository,
    requestedIds?: readonly string[],
    workspacePromise = repo.getWorkspace(),
  ) =>
    buildContext(
      repo,
      periodsFor(c, await workspacePromise),
      (records) => deps.analysisFor(c, repo, records),
      requestedIds,
      workspacePromise,
    )

  const buildContext = async (
    repo: WorkspaceRepository,
    periods: { period: Period; comparison: Period },
    analysisOf: (records: CanonicalRecord[]) => Promise<WorkspaceAnalysis>,
    requestedIds?: readonly string[],
    workspacePromise = repo.getWorkspace(),
  ) => {
    const needs = (prefix: string) =>
      requestedIds === undefined || requestedIds.some((id) => id.startsWith(prefix))
    const withAnalysis = needs('a.')
    const withSources = needs('s.')
    const withProducts = needs('p.')
    // Analysis needs canonical records. Reuse the same request-local snapshot when a
    // source metric is requested too; CRM and product-only requests skip it entirely.
    const recordsPromise = withAnalysis || withSources ? repo.listRecords() : Promise.resolve([])
    const connectionsPromise =
      withSources || withProducts ? repo.listConnections() : Promise.resolve([])
    const [workspace, connections, records, analysis, crm, products] = await Promise.all([
      workspacePromise,
      connectionsPromise,
      recordsPromise,
      withAnalysis ? recordsPromise.then(analysisOf) : Promise.resolve(null),
      needs('crm.')
        ? workspacePromise.then((workspace) => crmState(repo, workspace))
        : Promise.resolve(null),
      withProducts
        ? connectionsPromise.then((items) => productFacts(repo, items))
        : Promise.resolve([]),
    ])
    const sourceRecords = withSources ? records : []
    const at = now()
    const catalog = buildCatalog({
      workspace,
      connections,
      records: sourceRecords,
      analysis,
      crm,
      products,
      now: at,
    })
    const ctx: ValueContext = {
      workspace,
      records: sourceRecords,
      analysis,
      crm: deps.crm ?? null,
      products,
      period: periods.period,
      comparison: periods.comparison,
      now: at,
    }
    return { catalog, ctx, periods }
  }

  const pick = (catalog: CatalogMetric[], ids: string[]) => resolveMetrics(catalog, ids)

  // Scheduled delivery (report subscriptions) reads reports through the same catalog and values.
  configuredMetricReportSource = {
    async resolve(repo, reportId, viewerUserId) {
      const document = await repo.getWorkspaceDocument(REPORT_COLLECTION, reportId)
      if (!document) return 'deleted'
      const report = asReport(document)
      if (!canReadReport(report, viewerUserId)) return 'forbidden'
      return { name: report.name, days: report.days }
    },
    async render(repo, reportId, periods, lang) {
      const document = await repo.getWorkspaceDocument(REPORT_COLLECTION, reportId)
      if (!document) return null
      const report = asReport(document)
      const requestedIds = report.widgets.map((widget) => widget.metricId)
      const { catalog, ctx } = await buildContext(
        repo,
        periods,
        (records) => analyzeWorkspace(repo, { ...periods, now: now(), records }),
        requestedIds,
      )
      const { found, missing } = pick(catalog, requestedIds)
      const values = await metricValues(ctx, found, { series: false })
      const lines = found.map((metric, index) =>
        reportMetricLine(metric, values[index]!, ctx.workspace.baseCurrency, lang),
      )
      if (missing.length)
        lines.push(
          lang === 'ru'
            ? `<i>Больше не приходят: ${missing.length}</i>`
            : `<i>No longer arrive: ${missing.length}</i>`,
        )
      return lines
    },
  }

  /** Pipelines and deal owners a CRM widget can be narrowed to. Names of owners come from the team list. */
  const dimensionsFor = async (repo: WorkspaceRepository, workspace: Workspace) => {
    if (!deps.crm) return { pipelines: [], owners: [] }
    try {
      const [pipelines, totals] = await Promise.all([
        deps.crm.listPipelines(repo.workspaceId),
        deps.crm.dealTotals(repo.workspaceId, { currency: workspace.baseCurrency }),
      ])
      const owners = [
        ...new Set(totals.flatMap((row) => (row.ownerUserId ? [row.ownerUserId] : []))),
      ]
      return { pipelines: pipelines.map((item) => ({ id: item.id, name: item.name })), owners }
    } catch {
      return { pipelines: [], owners: [] }
    }
  }

  app.get('/workspaces/:workspaceId/metric-catalog', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const workspacePromise = repo.getWorkspace()
    const [{ catalog, periods }, dimensions] = await Promise.all([
      contextFor(c, repo, undefined, workspacePromise),
      workspacePromise.then((workspace) => dimensionsFor(repo, workspace)),
    ])
    return c.json({
      generatedAt: now().toISOString(),
      period: periods.period,
      metrics: catalog,
      dimensions,
    })
  })

  app.get('/workspaces/:workspaceId/metric-catalog/values', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const ids = parseIds(c.req.query('ids'), MAX_VALUE_IDS)
    const { catalog, ctx, periods } = await contextFor(c, repo, ids)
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
    const { catalog, ctx, periods } = await contextFor(c, repo, [id!])
    const metric = pick(catalog, [id!]).found[0]
    if (!metric) throw new HttpError(404, 'METRIC_NOT_FOUND', 'errors.notFound')
    const { rows, truncated } = await metricRows(ctx, metric)
    return c.json({ period: periods.period, metric, rows, truncated })
  })

  /** A CRM number grouped by owner, pipeline, stage, month or lost reason (report builder). */
  app.get('/workspaces/:workspaceId/metric-catalog/breakdown', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const [id] = parseIds(c.req.query('id'), 1)
    const by = c.req.query('by') ?? ''
    if (!(BREAKDOWN_DIMENSIONS as readonly string[]).includes(by)) invalid('by')
    const { catalog, ctx, periods } = await contextFor(c, repo, [id!])
    const metric = pick(catalog, [id!]).found[0]
    if (!metric) throw new HttpError(404, 'METRIC_NOT_FOUND', 'errors.notFound')
    const rows = await metricBreakdown(ctx, metric, by as BreakdownDimension)
    return c.json({
      period: periods.period,
      metric,
      by,
      supported: rows !== null,
      rows: rows ?? [],
    })
  })

  /** Values, daily series and rows with a manifest; the cabinet renders CSV, Excel and PDF. */
  app.get('/workspaces/:workspaceId/metric-catalog/export', async (c) => {
    const { repo } = await access(c, 'analytics.export')
    const ids = parseIds(c.req.query('ids'), MAX_EXPORT_IDS)
    const { catalog, ctx, periods } = await contextFor(c, repo, ids)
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
      if (!['version', 'widgets', 'seenConnections'].includes(key)) invalid(key, 'UNSUPPORTED')
    const version = parseVersion(body['version'])
    const widgets = parseWidgets(body['widgets'])
    const seen = 'seenConnections' in body ? parseSeenConnections(body['seenConnections']) : null
    const id = boardDocId(scope, userId)
    const current = asBoard(await repo.getWorkspaceDocument(BOARD_COLLECTION, id))
    if ((current?.version ?? 0) !== version)
      throw new HttpError(409, 'VERSION_CONFLICT', 'errors.conflict', undefined, undefined)
    const at = now().toISOString()
    const board: MetricBoard = {
      scope,
      version: version + 1,
      widgets,
      ...((seen ?? current?.seenConnections)
        ? { seenConnections: seen ?? current!.seenConnections! }
        : {}),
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

  // ── Home widget layout: the board's access rules, its own documents and versions. ──

  app.get('/workspaces/:workspaceId/metric-boards/home-layout', async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const userId = c.get('userId')
    const [personal, company] = await Promise.all([
      repo.getWorkspaceDocument(BOARD_COLLECTION, layoutDocId('personal', userId)),
      repo.getWorkspaceDocument(BOARD_COLLECTION, layoutDocId('company', userId)),
    ])
    return c.json({
      personal: asLayoutBoard(personal),
      company: asLayoutBoard(company),
      canEditCompany: workspaceRoleHasPermission(role, 'analytics.views.manage'),
    })
  })

  const saveLayout = async (c: Context<Env>, scope: 'personal' | 'company') => {
    const { repo } = await access(
      c,
      scope === 'company' ? 'analytics.views.manage' : 'dashboard.layout.manage',
    )
    const userId = c.get('userId')
    const body = await jsonObject(c)
    for (const key of Object.keys(body))
      if (!['version', 'layout'].includes(key)) invalid(key, 'UNSUPPORTED')
    const version = parseVersion(body['version'])
    const layout = parseHomeLayout(body['layout'])
    const id = layoutDocId(scope, userId)
    const current = asLayoutBoard(await repo.getWorkspaceDocument(BOARD_COLLECTION, id))
    if ((current?.version ?? 0) !== version)
      throw new HttpError(409, 'VERSION_CONFLICT', 'errors.conflict', undefined, undefined)
    const at = now().toISOString()
    const board: HomeLayoutBoard = {
      scope,
      version: version + 1,
      layout,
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
        details: { scope, kind: 'layout', widgets: layout.desktop.length },
      })
    return c.json({ board })
  }

  app.put('/workspaces/:workspaceId/metric-boards/home-layout/personal', (c) =>
    saveLayout(c, 'personal'),
  )
  app.put('/workspaces/:workspaceId/metric-boards/home-layout/company', (c) =>
    saveLayout(c, 'company'),
  )

  app.delete('/workspaces/:workspaceId/metric-boards/home-layout/personal', async (c) => {
    const { repo } = await access(c, 'dashboard.layout.manage')
    await repo.deleteWorkspaceDocument(BOARD_COLLECTION, layoutDocId('personal', c.get('userId')))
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
