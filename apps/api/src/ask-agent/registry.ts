import type {
  AskAeraLocale,
  AskBlockDto,
  AskBlockPeriodDto,
  AskBlockRevenueType,
  AskBlockTrust,
  AskBlockUnit,
  AskRecordsBlockDto,
  AskTableBlockDto,
} from '@aera/contracts/ask-aera'
import {
  maskContactPiiInText,
  workspaceRoleHasPermission,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import { isMetricKey } from '@aera/metrics'
import { z } from 'zod'
import { metricLabel } from '../telegram-text'
import { analysisPin, blockPeriod, catalogPin, delta } from './blocks'

/**
 * Ask agent tool registry (ADR-025, plan §2.2). Every tool is a read of an EXISTING cabinet route:
 * the executor calls the route in-process with the asker's own bearer, so the route's role,
 * record-scope, entitlement and validation checks apply unchanged. `requires` mirrors the route's
 * own gate and is kept equal to it by the parity test; the model only ever sees tools its role
 * may call. No write tool exists in this phase.
 */

export type AskToolDomain =
  | 'money'
  | 'deals'
  | 'tasks'
  | 'chats'
  | 'calendar'
  | 'service'
  | 'marketing'
  | 'leads'
  | 'reminders'
  | 'reports'
  | 'sources'

/** A number Core read from a route; the composer may only reference it as `{{fN}}`. */
export type AskFactInput = {
  key: string
  label: string
  value: number | null
  unit: AskBlockUnit
  currency: string | null
  revenueType?: AskBlockRevenueType
  period?: AskBlockPeriodDto
  trust?: AskBlockTrust
}

export type AskToolProjection = {
  /** Full projection for the cabinet: what the user already sees on the matching screen. */
  blocks: AskBlockDto[]
  facts: AskFactInput[]
  /** Reduced projection for the model: names and amounts, contact channels and notes masked. */
  model: unknown
  rows: number
  truncated: boolean
  limitations: string[]
}

export type AskToolContext = { locale: AskAeraLocale; at: Date; actorId: string }

export type AskToolDefinition<A = Record<string, unknown>> = {
  name: string
  domain: AskToolDomain
  kind: 'read'
  risk: 'T0'
  requires: readonly WorkspacePermission[]
  /** Russian description shown to the planner, with one or two example questions. */
  description: string
  examples: readonly string[]
  /** Strict schema (unknown keys rejected); its output is the tool's `A`. */
  input: z.ZodType
  /** The route, relative to `/v1/workspaces/:workspaceId`. GET only: pure reads. */
  request: (args: A, ctx: AskToolContext) => { path: string; query: Record<string, string> }
  project: (raw: unknown, args: A, ctx: AskToolContext) => AskToolProjection
  limits: { maxRows: number; timeoutMs: number }
}

const DAY_MS = 86_400_000
const ROUTE_DAYS = [7, 14, 30, 90]

export const periodSchema = z.union([
  z.object({ days: z.number().int().min(1).max(365) }).strict(),
  z
    .object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    })
    .strict(),
])
export type AskPeriodArg = z.infer<typeof periodSchema>

/** The route query for a period: `days` when the route accepts it, an exact range otherwise. */
export function periodQuery(period: AskPeriodArg | undefined, at: Date): Record<string, string> {
  if (!period) return { days: '30' }
  if ('days' in period) {
    if (ROUTE_DAYS.includes(period.days)) return { days: String(period.days) }
    return {
      from: new Date(at.getTime() - period.days * DAY_MS).toISOString(),
      to: at.toISOString(),
    }
  }
  const to = Date.parse(`${period.to}T00:00:00.000Z`) + DAY_MS
  return {
    from: `${period.from}T00:00:00.000Z`,
    to: new Date(Math.min(to, at.getTime())).toISOString(),
  }
}

const periodDays = (period: AskPeriodArg | undefined): number | null =>
  !period ? 30 : 'days' in period ? period.days : null

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null
const str = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const periodOf = (value: unknown, days: number | null): AskBlockPeriodDto | undefined => {
  const item = record(value)
  const from = str(item['from'])
  const to = str(item['to'])
  return from && to ? blockPeriod({ from, to }, days) : undefined
}
const TRUSTS: readonly AskBlockTrust[] = [
  'VERIFIED',
  'OBSERVED',
  'ATTRIBUTED',
  'DERIVED',
  'ESTIMATED',
  'DEGRADED',
  'UNAVAILABLE',
]
const trustOf = (value: unknown): AskBlockTrust =>
  TRUSTS.includes(value as AskBlockTrust) ? (value as AskBlockTrust) : 'DERIVED'
const unitOf = (value: unknown): AskBlockUnit =>
  value === 'money' || value === 'ratio' || value === 'days' ? value : 'count'

const CRM_LABELS: Record<string, { ru: string; en: string }> = {
  'crm.open_deals': { ru: 'Открытые сделки', en: 'Open deals' },
  'crm.open_amount': { ru: 'Сумма открытых сделок', en: 'Open deal value' },
  'crm.won_deals': { ru: 'Выигранные сделки', en: 'Won deals' },
  'crm.won_amount': { ru: 'Сумма выигранных сделок', en: 'Won deal value' },
  'crm.lost_deals': { ru: 'Проигранные сделки', en: 'Lost deals' },
  'crm.new_deals': { ru: 'Новые сделки', en: 'New deals' },
  'crm.win_rate': { ru: 'Доля выигранных', en: 'Win rate' },
}

export function catalogLabel(measure: string, locale: AskAeraLocale): string {
  if (isMetricKey(measure)) return metricLabel(measure, locale)
  return CRM_LABELS[measure]?.[locale] ?? measure
}

const revenueTypeOf = (measure: string): AskBlockRevenueType | undefined => {
  const map: Record<string, AskBlockRevenueType> = {
    verified_paid_revenue: 'VERIFIED_PAID_REVENUE',
    expected_revenue: 'EXPECTED_REVENUE',
    committed_revenue: 'COMMITTED_REVENUE',
    refunded_revenue: 'REFUNDED_REVENUE',
    net_verified_revenue: 'NET_VERIFIED_REVENUE',
    attributed_verified_revenue: 'ATTRIBUTED_VERIFIED_REVENUE',
    avg_verified_revenue_per_completed: 'VERIFIED_PAID_REVENUE',
  }
  return map[measure] ?? (measure.startsWith('crm.') ? 'DEAL_VALUE' : undefined)
}

function table(
  title: string,
  columns: AskTableBlockDto['columns'],
  rows: AskTableBlockDto['rows'],
  options: { currency: string | null; total: number | null; maxRows: number },
): AskTableBlockDto {
  return {
    type: 'table',
    title,
    columns,
    rows: rows.slice(0, options.maxRows),
    currency: options.currency,
    total: options.total,
    truncated: (options.total ?? rows.length) > Math.min(rows.length, options.maxRows),
  }
}

const ru = (locale: AskAeraLocale, a: string, b: string) => (locale === 'ru' ? a : b)

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,120}$/

/**
 * A list of entities as a `records` block: the first table column is the title, the rest are
 * fields; `href` is the entity's own cabinet screen when it has one.
 */
function recordsFrom(
  source: AskTableBlockDto,
  object: AskRecordsBlockDto['object'],
  ids: ReadonlyArray<string | null>,
  href: (id: string) => string | null,
): AskRecordsBlockDto {
  const [first, ...rest] = source.columns
  return {
    type: 'records',
    object,
    title: source.title,
    items: source.rows.map((row, index) => {
      const id = ids[index]
      const safe = id && SAFE_ID.test(id) ? id : null
      return {
        id: safe ?? `row_${index + 1}`,
        title: String(row[first?.key ?? ''] ?? '—'),
        subtitle: null,
        fields: rest.map((column) => ({
          label: column.label,
          value: row[column.key] ?? null,
          ...(column.unit ? { unit: column.unit } : {}),
        })),
        href: safe ? href(encodeURIComponent(safe)) : null,
      }
    }),
    currency: source.currency,
    total: source.total,
    truncated: source.truncated,
  }
}

/** Free text shown to the model: names stay, contact channels are masked. */
const maskText = (value: unknown) =>
  value === null || value === undefined
    ? null
    : maskContactPiiInText(String(value), { email: true, phone: true })

// ── Деньги ───────────────────────────────────────────────────────────────────────────────────

const METRIC_ID = /^[A-Za-z0-9_.-]{1,120}$/

const metricsValues: AskToolDefinition<{
  metricIds: string[]
  period?: AskPeriodArg
  series?: boolean
}> = {
  name: 'metrics.values',
  domain: 'money',
  kind: 'read',
  risk: 'T0',
  requires: ['analytics.read'],
  description:
    'Значения показателей из каталога за период и за равный прошлый период: выручка (a.verified_paid_revenue), ждём оплату (a.expected_revenue), средний чек (a.avg_verified_revenue_per_completed), сделки (a.completed_outcomes), заявки (a.new_intents), конверсия (a.lead_to_completed_rate).',
  examples: ['Сколько мы заработали за неделю?', 'Какой средний чек за месяц?'],
  input: z
    .object({
      metricIds: z.array(z.string().regex(METRIC_ID)).min(1).max(8),
      period: periodSchema.optional(),
      series: z.boolean().optional(),
    })
    .strict(),
  request: (args, ctx) => ({
    path: '/metric-catalog/values',
    query: {
      ids: args.metricIds.join(','),
      series: args.series ? '1' : '0',
      ...periodQuery(args.period, ctx.at),
    },
  }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const days = periodDays(args.period)
    const period = periodOf(body['period'], days)
    const comparisonPeriod = periodOf(body['comparison'], days)
    const metrics = list(body['metrics']).map(record)
    const values = list(body['values']).map(record)
    const blocks: AskBlockDto[] = []
    const facts: AskFactInput[] = []
    const limitations: string[] = []
    metrics.forEach((metric, index) => {
      const value = values[index] ?? {}
      const measure = str(metric['measure']) ?? str(metric['id']) ?? 'metric'
      const label = catalogLabel(measure, ctx.locale)
      const unit = unitOf(metric['unit'])
      const currency = unit === 'money' ? (str(value['currency']) ?? str(metric['currency'])) : null
      const revenueType = unit === 'money' ? revenueTypeOf(measure) : undefined
      const current = num(value['value'])
      const previous = num(value['comparison'])
      const trust = trustOf(metric['trust'])
      const pin = analysisPin(measure, days, 'number')
      if (!period) return
      blocks.push({
        type: 'metric',
        metricKey: str(metric['id']) ?? measure,
        label,
        value: current,
        unit,
        currency,
        ...(revenueType ? { revenueType } : {}),
        comparison: previous,
        delta: delta(current, previous),
        trust,
        period,
        comparisonPeriod: comparisonPeriod ?? null,
        ...(current === null
          ? { unavailableReason: ru(ctx.locale, 'нет данных за период', 'no data for the period') }
          : {}),
        ...(pin ? { pin } : {}),
      })
      const base = { unit, currency, ...(revenueType ? { revenueType } : {}), trust }
      facts.push({ key: `${measure}`, label, value: current, ...base, period })
      if (comparisonPeriod)
        facts.push({
          key: `${measure}.previous`,
          label: `${label} ${ru(ctx.locale, 'за прошлый период', 'previous period')}`,
          value: previous,
          ...base,
          period: comparisonPeriod,
        })
      const points = list(value['series']).map(record)
      if (args.series && points.length > 1)
        blocks.push({
          type: 'chart',
          chart: 'line',
          metricKey: str(metric['id']) ?? measure,
          label,
          unit,
          currency,
          ...(revenueType ? { revenueType } : {}),
          series: [
            {
              key: measure,
              label,
              points: points.map((point) => ({
                t: str(point['date']) ?? '',
                v: num(point['value']),
              })),
            },
          ],
          period,
          ...(analysisPin(measure, days, 'line')
            ? { pin: analysisPin(measure, days, 'line')! }
            : {}),
        })
      if (trust === 'DEGRADED')
        limitations.push(ru(ctx.locale, `${label}: данные неполные.`, `${label}: incomplete data.`))
    })
    if (list(body['missing']).length)
      limitations.push(
        ru(ctx.locale, 'Часть показателей недоступна.', 'Some metrics are unavailable.'),
      )
    return {
      blocks,
      facts,
      model: facts.map(({ key, label, value, unit, currency }) => ({
        key,
        label,
        value,
        unit,
        currency,
      })),
      rows: metrics.length,
      truncated: false,
      limitations,
    }
  },
  limits: { maxRows: 8, timeoutMs: 8_000 },
}

const revenueSummary: AskToolDefinition<{ period?: AskPeriodArg }> = {
  name: 'revenue.summary',
  domain: 'money',
  kind: 'read',
  risk: 'T0',
  requires: ['analytics.read'],
  description:
    'Оплаченная выручка за период с разбивкой по дням (для графика и сравнения периодов), возвраты отдельно. Ожидаемые деньги сюда не входят.',
  examples: ['Сравни выручку ноября с октябрём', 'Покажи выручку по дням за месяц'],
  input: z.object({ period: periodSchema.optional() }).strict(),
  request: (args, ctx) => ({ path: '/revenue', query: periodQuery(args.period, ctx.at) }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const days = periodDays(args.period)
    const currency = str(body['currency'])
    const period = periodOf(body['period'], days)
    const metrics = list(body['metrics']).map(record)
    const paid = metrics.find((metric) => metric['key'] === 'verified_paid_revenue')
    const blocks: AskBlockDto[] = []
    const facts: AskFactInput[] = []
    const label = metricLabel('verified_paid_revenue', ctx.locale)
    const trust = trustOf(paid?.['trust'])
    if (paid && period) {
      const value = num(paid['value'])
      const comparison = num(paid['comparisonValue'])
      facts.push({
        key: 'verified_paid_revenue',
        label,
        value,
        unit: 'money',
        currency,
        revenueType: 'VERIFIED_PAID_REVENUE',
        period,
        trust,
      })
      const pin = analysisPin('verified_paid_revenue', days, 'line')
      blocks.push({
        type: 'metric',
        metricKey: 'verified_paid_revenue',
        label,
        value,
        unit: 'money',
        currency,
        revenueType: 'VERIFIED_PAID_REVENUE',
        comparison,
        delta: delta(value, comparison),
        trust,
        period,
        comparisonPeriod: null,
        ...(value === null
          ? { unavailableReason: ru(ctx.locale, 'нет оплат с суммой', 'no payments with amounts') }
          : {}),
        ...(pin ? { pin } : {}),
      })
    }
    const daily = list(body['dailyLocal'] ?? body['daily']).map(record)
    if (period && daily.length > 1)
      blocks.push({
        type: 'chart',
        chart: daily.length > 45 ? 'line' : 'bar',
        metricKey: 'verified_paid_revenue',
        label,
        unit: 'money',
        currency,
        revenueType: 'VERIFIED_PAID_REVENUE',
        series: [
          {
            key: 'verified_paid_revenue',
            label,
            points: daily.map((row) => ({
              t: str(row['date']) ?? '',
              v: num(row['verifiedPaid']),
            })),
          },
        ],
        period,
      })
    return {
      blocks,
      facts,
      model: { paid: facts[0]?.value ?? null, currency, days: daily.length },
      rows: daily.length,
      truncated: false,
      limitations:
        trust === 'DEGRADED'
          ? [ru(ctx.locale, 'Данные об оплатах неполные.', 'Payment data is incomplete.')]
          : [],
    }
  },
  limits: { maxRows: 400, timeoutMs: 8_000 },
}

const BREAKDOWN_BY = ['owner', 'pipeline', 'stage', 'month', 'lost_reason'] as const

const metricsBreakdown: AskToolDefinition<{
  metricId: string
  by: (typeof BREAKDOWN_BY)[number]
  period?: AskPeriodArg
}> = {
  name: 'metrics.breakdown',
  domain: 'money',
  kind: 'read',
  risk: 'T0',
  requires: ['analytics.read'],
  description:
    'Разрез показателя CRM (crm.won_amount, crm.won_deals, crm.open_amount, crm.lost_deals) по менеджеру, воронке, этапу, месяцу или причине отказа.',
  examples: ['Кто из менеджеров выиграл больше сделок?', 'Почему проигрываем сделки?'],
  input: z
    .object({
      metricId: z.string().regex(METRIC_ID),
      by: z.enum(BREAKDOWN_BY),
      period: periodSchema.optional(),
    })
    .strict(),
  request: (args, ctx) => ({
    path: '/metric-catalog/breakdown',
    query: { id: args.metricId, by: args.by, ...periodQuery(args.period, ctx.at) },
  }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const metric = record(body['metric'])
    const measure = str(metric['measure']) ?? args.metricId
    const unit = unitOf(metric['unit'])
    const currency = unit === 'money' ? str(metric['currency']) : null
    const rows = list(body['rows']).map(record)
    const label = catalogLabel(measure, ctx.locale)
    const revenueType = unit === 'money' ? revenueTypeOf(measure) : undefined
    const maxRows = 25
    const block = table(
      label,
      [
        { key: 'slice', label: ru(ctx.locale, 'Срез', 'Slice'), unit: 'text' },
        { key: 'value', label, unit, ...(revenueType ? { revenueType } : {}) },
      ],
      rows.map((row) => ({
        slice: str(row['label']) ?? str(row['key']) ?? '—',
        value: num(row['value']),
      })),
      { currency, total: rows.length, maxRows },
    )
    const pin = catalogPin(args.metricId, periodDays(args.period), 'table', args.by)
    if (pin) block.pin = pin
    return {
      blocks: body['supported'] === false ? [] : [block],
      facts: rows.slice(0, maxRows).map((row, index) => ({
        key: `${measure}.${index}`,
        label: `${label}: ${str(row['label']) ?? str(row['key']) ?? '—'}`,
        value: num(row['value']),
        unit,
        currency,
        ...(revenueType ? { revenueType } : {}),
      })),
      model: block.rows,
      rows: block.rows.length,
      truncated: block.truncated,
      limitations:
        body['supported'] === false
          ? [ru(ctx.locale, 'Этот разрез недоступен.', 'This breakdown is unavailable.')]
          : [],
    }
  },
  limits: { maxRows: 25, timeoutMs: 8_000 },
}

// ── Сделки ───────────────────────────────────────────────────────────────────────────────────

const CRM_PATH = { deal: 'deals', contact: 'contacts', company: 'companies' } as const
const CRM_ID = /^[A-Za-z0-9_-]{1,80}$/

/** The model's view of one CRM row: name and amount kept, contact channels masked. */
function crmModelRow(item: Record<string, unknown>) {
  const name = str(item['displayName']) ?? str(item['name']) ?? '—'
  return {
    name: maskContactPiiInText(name, { email: true, phone: true }),
    amountMinor: num(item['amountMinor']),
    currency: str(item['currency']),
    stageId: str(item['stageId']),
    email: item['email'] ? '[email]' : null,
    phone: item['phone'] ? '[phone]' : null,
  }
}

const recordsSearch: AskToolDefinition<{
  object: keyof typeof CRM_PATH
  q?: string
  stageId?: string
  pipelineId?: string
  limit?: number
}> = {
  name: 'records.search',
  domain: 'deals',
  kind: 'read',
  risk: 'T0',
  requires: ['crm.read'],
  description:
    'Поиск сделок, клиентов или компаний в CRM AERA по названию и фильтрам. Возвращает только записи, доступные спрашивающему.',
  examples: ['Что со сделкой «Ромашка»?', 'Покажи мои сделки на этапе «Договор»'],
  input: z
    .object({
      object: z.enum(['deal', 'contact', 'company']),
      q: z.string().trim().min(1).max(120).optional(),
      stageId: z.string().regex(CRM_ID).optional(),
      pipelineId: z.string().regex(CRM_ID).optional(),
      limit: z.number().int().min(1).max(25).optional(),
    })
    .strict(),
  request: (args) => ({
    path: `/crm/${CRM_PATH[args.object]}`,
    query: {
      limit: String(args.limit ?? 10),
      ...(args.q ? { q: args.q } : {}),
      ...(args.stageId ? { stageId: args.stageId } : {}),
      ...(args.pipelineId ? { pipelineId: args.pipelineId } : {}),
    },
  }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const items = list(body['items']).map(record)
    const maxRows = args.limit ?? 10
    const isDeal = args.object === 'deal'
    const currency = isDeal ? (str(items[0]?.['currency']) ?? null) : null
    const block = table(
      ru(
        ctx.locale,
        isDeal ? 'Сделки' : args.object === 'contact' ? 'Клиенты' : 'Компании',
        isDeal ? 'Deals' : args.object === 'contact' ? 'Clients' : 'Companies',
      ),
      [
        { key: 'name', label: ru(ctx.locale, 'Название', 'Name'), unit: 'text' },
        ...(isDeal
          ? [
              {
                key: 'amount',
                label: ru(ctx.locale, 'Сумма сделки', 'Deal value'),
                unit: 'money' as const,
                revenueType: 'DEAL_VALUE' as const,
              },
              {
                key: 'closeDate',
                label: ru(ctx.locale, 'Ожидаемое закрытие', 'Expected close'),
                unit: 'text' as const,
              },
            ]
          : []),
        { key: 'updated', label: ru(ctx.locale, 'Обновлено', 'Updated'), unit: 'text' },
      ],
      items.map((item) => ({
        name: str(item['displayName']) ?? str(item['name']) ?? '—',
        ...(isDeal
          ? {
              // A deal in another currency is not shown in this table's currency.
              amount: str(item['currency']) === currency ? num(item['amountMinor']) : null,
              closeDate: str(item['expectedCloseDate']),
            }
          : {}),
        updated: (str(item['updatedAt']) ?? '').slice(0, 10) || null,
      })),
      { currency, total: body['nextCursor'] ? null : items.length, maxRows },
    )
    if (body['nextCursor']) block.truncated = true
    return {
      blocks: [
        recordsFrom(
          block,
          args.object,
          items.map((item) => str(item['id'])),
          (id) => `/work/records/${args.object}/${id}`,
        ),
      ],
      facts: [
        {
          key: `${args.object}.found`,
          label: ru(ctx.locale, 'Найдено записей', 'Records found'),
          value: block.truncated ? null : block.rows.length,
          unit: 'count',
          currency: null,
        },
      ],
      model: items.slice(0, maxRows).map(crmModelRow),
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: block.truncated
        ? [ru(ctx.locale, 'Показаны первые записи.', 'Only the first records are shown.')]
        : [],
    }
  },
  limits: { maxRows: 25, timeoutMs: 8_000 },
}

const recordsGet: AskToolDefinition<{ object: keyof typeof CRM_PATH; id: string }> = {
  name: 'records.get',
  domain: 'deals',
  kind: 'read',
  risk: 'T0',
  requires: ['crm.read'],
  description: 'Карточка одной сделки, клиента или компании по id из records.search.',
  examples: ['Расскажи про эту сделку'],
  input: z
    .object({ object: z.enum(['deal', 'contact', 'company']), id: z.string().regex(CRM_ID) })
    .strict(),
  request: (args) => ({
    path: `/crm/${CRM_PATH[args.object]}/${encodeURIComponent(args.id)}`,
    query: {},
  }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const item = record(body['record'])
    const name = str(item['displayName']) ?? str(item['name']) ?? '—'
    const amount = num(item['amountMinor'])
    const currency = str(item['currency'])
    const rows: AskTableBlockDto['rows'] = [
      { field: ru(ctx.locale, 'Название', 'Name'), value: name },
      ...(args.object === 'deal'
        ? [{ field: ru(ctx.locale, 'Сумма сделки', 'Deal value'), value: amount }]
        : []),
      ...(str(item['email']) ? [{ field: 'Email', value: str(item['email']) }] : []),
      ...(str(item['phone'])
        ? [{ field: ru(ctx.locale, 'Телефон', 'Phone'), value: str(item['phone']) }]
        : []),
      ...list(body['associations'])
        .map(record)
        .slice(0, 10)
        .map((link) => ({
          field: ru(ctx.locale, 'Связь', 'Linked'),
          value: str(link['displayName']) ?? '—',
        })),
    ]
    return {
      blocks: [
        {
          type: 'table',
          title: name,
          columns: [
            { key: 'field', label: ru(ctx.locale, 'Поле', 'Field'), unit: 'text' },
            { key: 'value', label: ru(ctx.locale, 'Значение', 'Value'), unit: 'text' },
          ],
          rows: rows.map((row) =>
            row['value'] === amount && amount !== null
              ? {
                  ...row,
                  value: new Intl.NumberFormat(ctx.locale === 'ru' ? 'ru-RU' : 'en-US', {
                    style: 'currency',
                    currency: currency ?? 'RUB',
                    maximumFractionDigits: 0,
                  }).format(amount / 100),
                }
              : row,
          ),
          currency,
          total: rows.length,
          truncated: false,
        },
      ],
      facts:
        args.object === 'deal'
          ? [
              {
                key: 'deal.amount',
                label: ru(ctx.locale, `Сумма сделки «${name}»`, `Deal value «${name}»`),
                value: amount,
                unit: 'money',
                currency,
                revenueType: 'DEAL_VALUE',
              },
            ]
          : [],
      model: crmModelRow(item),
      rows: 1,
      truncated: false,
      limitations: [],
    }
  },
  limits: { maxRows: 1, timeoutMs: 8_000 },
}

const recordsFunnel: AskToolDefinition<{ pipelineId?: string; period?: AskPeriodArg }> = {
  name: 'records.funnel',
  domain: 'deals',
  kind: 'read',
  risk: 'T0',
  requires: ['records.read'],
  description:
    'Воронка сделок CRM AERA: сколько сделок дошло до каждого этапа, конверсия от начала, доля выигранных.',
  examples: ['Какая конверсия воронки по этапам за месяц?'],
  input: z
    .object({ pipelineId: z.string().regex(CRM_ID).optional(), period: periodSchema.optional() })
    .strict(),
  request: (args, ctx) => {
    const range = args.period ? periodQuery(args.period, ctx.at) : {}
    const from =
      range['from'] ??
      (range['days']
        ? new Date(ctx.at.getTime() - Number(range['days']) * DAY_MS).toISOString()
        : undefined)
    return {
      path: '/records/funnel',
      query: {
        ...(args.pipelineId ? { pipelineId: args.pipelineId } : {}),
        ...(from ? { from, to: range['to'] ?? ctx.at.toISOString() } : {}),
      },
    }
  },
  project: (raw, _args, ctx) => {
    const pipelines = list(record(raw)['pipelines']).map(record)
    const rows: AskTableBlockDto['rows'] = []
    const facts: AskFactInput[] = []
    for (const pipeline of pipelines.slice(0, 3)) {
      const pipelineName = str(pipeline['name']) ?? '—'
      for (const stage of list(pipeline['stages']).map(record)) {
        if (stage['kind'] !== 'open') continue
        rows.push({
          stage:
            pipelines.length > 1 ? `${pipelineName}: ${str(stage['name'])}` : str(stage['name']),
          reached: num(stage['reached']),
          conversion: num(stage['conversionFromStart']),
        })
      }
      facts.push({
        key: `funnel.${facts.length}.win_rate`,
        label: ru(ctx.locale, `Доля выигранных, ${pipelineName}`, `Win rate, ${pipelineName}`),
        value: num(pipeline['winRate']),
        unit: 'ratio',
        currency: null,
      })
    }
    const block = table(
      ru(ctx.locale, 'Воронка по этапам', 'Funnel by stage'),
      [
        { key: 'stage', label: ru(ctx.locale, 'Этап', 'Stage'), unit: 'text' },
        { key: 'reached', label: ru(ctx.locale, 'Дошло сделок', 'Deals reached'), unit: 'count' },
        {
          key: 'conversion',
          label: ru(ctx.locale, 'Конверсия от начала', 'Conversion from start'),
          unit: 'ratio',
        },
      ],
      rows,
      { currency: null, total: rows.length, maxRows: 30 },
    )
    return {
      blocks: [block],
      facts,
      model: block.rows,
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: [],
    }
  },
  limits: { maxRows: 30, timeoutMs: 8_000 },
}

const dealsStale: AskToolDefinition<{ minIdleDays?: number; limit?: number }> = {
  name: 'deals.stale',
  domain: 'deals',
  kind: 'read',
  risk: 'T0',
  requires: ['sales.read'],
  description:
    'Сделки из подключённой CRM, которые засиделись на этапе дольше порога: этап, сколько дней без движения, сумма сделки.',
  examples: ['Какие сделки зависли дольше двух недель?'],
  input: z
    .object({
      minIdleDays: z.number().int().min(1).max(365).optional(),
      limit: z.number().int().min(1).max(25).optional(),
    })
    .strict(),
  request: () => ({ path: '/stale-deals', query: {} }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const all = list(body['deals'])
      .map(record)
      .filter((deal) => (num(deal['idleDays']) ?? 0) >= (args.minIdleDays ?? 0))
    const currency = str(all[0]?.['currency']) ?? null
    const maxRows = args.limit ?? 10
    const block = table(
      ru(ctx.locale, 'Зависшие сделки', 'Stalled deals'),
      [
        { key: 'deal', label: ru(ctx.locale, 'Сделка', 'Deal'), unit: 'text' },
        { key: 'stage', label: ru(ctx.locale, 'Этап', 'Stage'), unit: 'text' },
        { key: 'idle', label: ru(ctx.locale, 'Дней без движения', 'Idle days'), unit: 'days' },
        {
          key: 'amount',
          label: ru(ctx.locale, 'Сумма сделки', 'Deal value'),
          unit: 'money',
          revenueType: 'DEAL_VALUE',
        },
      ],
      all.map((deal) => ({
        deal: str(deal['label']) ?? '—',
        stage: str(deal['stageName']),
        idle: num(deal['idleDays']),
        amount: str(deal['currency']) === currency ? num(deal['expectedValueMinor']) : null,
      })),
      { currency, total: all.length, maxRows },
    )
    return {
      blocks: [block],
      facts: [
        {
          key: 'stale.count',
          label: ru(ctx.locale, 'Зависших сделок', 'Stalled deals'),
          value: all.length,
          unit: 'count',
          currency: null,
        },
      ],
      model: block.rows.map((row) => ({
        ...row,
        deal: maskContactPiiInText(String(row['deal']), { email: true, phone: true }),
      })),
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: [],
    }
  },
  limits: { maxRows: 25, timeoutMs: 8_000 },
}

// ── Задачи ───────────────────────────────────────────────────────────────────────────────────

const tasksList: AskToolDefinition<{
  mine?: boolean
  status?: 'open' | 'completed'
  overdue?: boolean
  dueBefore?: string
  limit?: number
}> = {
  name: 'tasks.list',
  domain: 'tasks',
  kind: 'read',
  risk: 'T0',
  requires: ['tasks.read'],
  description:
    'Задачи: мои или все, открытые или выполненные, просроченные, со сроком до даты. Отсортированы по сроку.',
  examples: ['Какие у меня задачи на сегодня и что просрочено?'],
  input: z
    .object({
      mine: z.boolean().optional(),
      status: z.enum(['open', 'completed']).optional(),
      overdue: z.boolean().optional(),
      dueBefore: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      limit: z.number().int().min(1).max(25).optional(),
    })
    .strict(),
  request: (args, ctx) => ({
    path: '/tasks',
    query: {
      limit: String(args.limit ?? 15),
      sort: 'dueAt',
      direction: 'asc',
      ...(args.mine ? { ownerId: ctx.actorId } : {}),
      ...(args.overdue ? { status: 'open', dueBefore: ctx.at.toISOString() } : {}),
      ...(!args.overdue && args.status ? { status: args.status } : {}),
      ...(!args.overdue && args.dueBefore ? { dueBefore: `${args.dueBefore}T23:59:59.999Z` } : {}),
    },
  }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const items = list(body['items']).map(record)
    const total = num(body['total'])
    const block = table(
      ru(
        ctx.locale,
        args.overdue ? 'Просроченные задачи' : 'Задачи',
        args.overdue ? 'Overdue tasks' : 'Tasks',
      ),
      [
        { key: 'task', label: ru(ctx.locale, 'Задача', 'Task'), unit: 'text' },
        { key: 'due', label: ru(ctx.locale, 'Срок', 'Due'), unit: 'text' },
        { key: 'status', label: ru(ctx.locale, 'Статус', 'Status'), unit: 'text' },
      ],
      items.map((task) => ({
        task: str(task['title']) ?? '—',
        due: (str(task['dueAt']) ?? '').slice(0, 10) || null,
        status:
          task['status'] === 'open'
            ? ru(ctx.locale, 'открыта', 'open')
            : task['status'] === 'completed'
              ? ru(ctx.locale, 'выполнена', 'done')
              : ru(ctx.locale, 'отменена', 'cancelled'),
      })),
      { currency: null, total, maxRows: args.limit ?? 15 },
    )
    return {
      blocks: [
        recordsFrom(
          block,
          'task',
          items.map((task) => str(task['id'])),
          (id) => `/work/tasks/${id}`,
        ),
      ],
      facts: [
        {
          key: 'tasks.total',
          label: ru(
            ctx.locale,
            args.overdue ? 'Просроченных задач' : 'Задач',
            args.overdue ? 'Overdue tasks' : 'Tasks',
          ),
          value: total,
          unit: 'count',
          currency: null,
        },
      ],
      model: block.rows.map((row) => ({
        ...row,
        task: maskContactPiiInText(String(row['task']), { email: true, phone: true }),
      })),
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: [],
    }
  },
  limits: { maxRows: 25, timeoutMs: 8_000 },
}

const tasksAnalytics: AskToolDefinition<Record<string, never>> = {
  name: 'tasks.analytics',
  domain: 'tasks',
  kind: 'read',
  risk: 'T0',
  requires: ['tasks.read'],
  description: 'Сводка по задачам: всего, просрочено, на сегодня, по исполнителям.',
  examples: ['Кто из менеджеров чаще всего просрочивает задачи?'],
  input: z.object({}).strict(),
  request: () => ({ path: '/tasks/analytics', query: {} }),
  project: (raw, _args, ctx) => {
    const body = record(raw)
    const due = record(body['byDue'])
    const owners = list(body['byOwner']).map(record)
    const fact = (key: string, label: string, value: unknown): AskFactInput => ({
      key,
      label,
      value: num(value),
      unit: 'count',
      currency: null,
    })
    const block = table(
      ru(ctx.locale, 'Открытые задачи по исполнителям', 'Open tasks by owner'),
      [
        { key: 'owner', label: ru(ctx.locale, 'Исполнитель', 'Owner'), unit: 'text' },
        { key: 'count', label: ru(ctx.locale, 'Задач', 'Tasks'), unit: 'count' },
      ],
      owners.map((row) => ({
        owner: str(row['ownerId']) ?? ru(ctx.locale, 'без исполнителя', 'unassigned'),
        count: num(row['count']),
      })),
      { currency: null, total: owners.length, maxRows: 20 },
    )
    return {
      blocks: [block],
      facts: [
        fact('tasks.total', ru(ctx.locale, 'Всего задач', 'Tasks in total'), body['total']),
        fact('tasks.overdue', ru(ctx.locale, 'Просрочено', 'Overdue'), due['overdue']),
        fact('tasks.today', ru(ctx.locale, 'На сегодня', 'Due today'), due['today']),
      ],
      model: { byDue: due, owners: block.rows },
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: [],
    }
  },
  limits: { maxRows: 20, timeoutMs: 8_000 },
}

// ── Step 5: чаты, календарь, сервис, лиды, напоминания, отчёты, источники, маркетинг, продажи ──

const count = (key: string, label: string, value: number | null): AskFactInput => ({
  key,
  label,
  value,
  unit: 'count',
  currency: null,
})
const day = (value: unknown) => (str(value) ?? '').slice(0, 10) || null
const localTime = (value: unknown, locale: AskAeraLocale) => {
  const raw = str(value)
  if (!raw || Number.isNaN(Date.parse(raw))) return null
  return new Intl.DateTimeFormat(locale === 'ru' ? 'ru-RU' : 'en-US', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(new Date(raw))
}

const INBOX_ATTENTION = ['new', 'reply', 'high', 'problems'] as const

const inboxList: AskToolDefinition<{
  attention?: (typeof INBOX_ATTENTION)[number]
  mine?: boolean
  unassigned?: boolean
  limit?: number
}> = {
  name: 'inbox.list',
  domain: 'chats',
  kind: 'read',
  risk: 'T0',
  requires: ['crm.read'],
  description:
    'Диалоги с клиентами во «Входящих»: без ответа (attention=reply), новые, важные, с проблемами; мои или без ответственного. Тексты сообщений не передаются.',
  examples: ['На какие чаты мы не ответили сегодня?'],
  input: z
    .object({
      attention: z.enum(INBOX_ATTENTION).optional(),
      mine: z.boolean().optional(),
      unassigned: z.boolean().optional(),
      limit: z.number().int().min(1).max(25).optional(),
    })
    .strict(),
  request: (args) => ({
    path: '/inbox/conversations',
    query: {
      limit: String(args.limit ?? 15),
      ...(args.attention ? { attention: args.attention } : {}),
      ...(args.mine ? { assignee: 'me' } : args.unassigned ? { assignee: 'none' } : {}),
    },
  }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const rows = list(body['conversations']).map(record)
    const overview = record(body['overview'])
    const block = table(
      ru(ctx.locale, 'Диалоги', 'Conversations'),
      [
        { key: 'title', label: ru(ctx.locale, 'Диалог', 'Conversation'), unit: 'text' },
        { key: 'last', label: ru(ctx.locale, 'Последнее сообщение', 'Last message'), unit: 'text' },
        { key: 'unread', label: ru(ctx.locale, 'Непрочитано', 'Unread'), unit: 'count' },
      ],
      rows.map((row) => ({
        title: str(row['displayName']) ?? str(row['title']) ?? '—',
        last: localTime(row['lastMessageAt'], ctx.locale),
        unread: num(row['unreadCount']),
      })),
      { currency: null, total: null, maxRows: args.limit ?? 15 },
    )
    return {
      blocks: [
        recordsFrom(
          block,
          'chat',
          rows.map((row) => str(row['id'])),
          (id) => `/sales/chats?conversation=${id}`,
        ),
      ],
      facts: [
        count(
          'chats.shown',
          ru(ctx.locale, 'Диалогов в списке', 'Conversations listed'),
          rows.length,
        ),
        count(
          'chats.needs_reply',
          ru(ctx.locale, 'Ждут ответа', 'Awaiting a reply'),
          num(overview['needsReply']),
        ),
        count(
          'chats.unassigned',
          ru(ctx.locale, 'Без ответственного', 'Unassigned'),
          num(overview['unassigned']),
        ),
      ],
      // Titles only: message texts never reach the model from a list.
      model: block.rows.map((row) => ({ ...row, title: maskText(row['title']) })),
      rows: block.rows.length,
      truncated: rows.length >= (args.limit ?? 15),
      limitations: [],
    }
  },
  limits: { maxRows: 25, timeoutMs: 8_000 },
}

const calendarEvents: AskToolDefinition<{ days?: number; team?: boolean }> = {
  name: 'calendar.events',
  domain: 'calendar',
  kind: 'read',
  risk: 'T0',
  requires: ['sales.read'],
  description:
    'Встречи и звонки в календаре с сегодняшнего дня на N дней вперёд (по умолчанию 7), плюс задачи со сроком в эти дни.',
  examples: ['Что у меня в календаре на этой неделе?'],
  input: z
    .object({ days: z.number().int().min(1).max(31).optional(), team: z.boolean().optional() })
    .strict(),
  request: (args, ctx) => {
    const from = new Date(
      Date.UTC(ctx.at.getUTCFullYear(), ctx.at.getUTCMonth(), ctx.at.getUTCDate()),
    )
    return {
      path: '/calendar',
      query: {
        from: from.toISOString(),
        to: new Date(from.getTime() + (args.days ?? 7) * DAY_MS).toISOString(),
        ...(args.team ? { owner: 'all' } : {}),
      },
    }
  },
  project: (raw, _args, ctx) => {
    const body = record(raw)
    const events = list(body['events'])
      .map(record)
      .filter((event) => event['status'] !== 'cancelled')
      .sort((a, b) => String(a['startsAt']).localeCompare(String(b['startsAt'])))
    const tasks = list(body['tasks'])
    const block = table(
      ru(ctx.locale, 'Календарь', 'Calendar'),
      [
        { key: 'title', label: ru(ctx.locale, 'Событие', 'Event'), unit: 'text' },
        { key: 'when', label: ru(ctx.locale, 'Когда', 'When'), unit: 'text' },
      ],
      events.map((event) => ({
        title: str(event['title']) ?? '—',
        when: localTime(event['startsAt'], ctx.locale),
      })),
      { currency: null, total: events.length, maxRows: 20 },
    )
    return {
      blocks: [
        recordsFrom(
          block,
          'event',
          events.map((event) => str(event['id'])),
          () => '/sales/calendar',
        ),
      ],
      facts: [
        count('calendar.events', ru(ctx.locale, 'Событий', 'Events'), events.length),
        count('calendar.tasks', ru(ctx.locale, 'Задач со сроком', 'Tasks due'), tasks.length),
      ],
      model: block.rows.map((row) => ({ ...row, title: maskText(row['title']) })),
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: [],
    }
  },
  limits: { maxRows: 20, timeoutMs: 8_000 },
}

const serviceTickets: AskToolDefinition<{
  sla?: 'breached' | 'at_risk'
  mine?: boolean
  open?: boolean
  q?: string
  limit?: number
}> = {
  name: 'service.tickets',
  domain: 'service',
  kind: 'read',
  risk: 'T0',
  requires: ['service.read'],
  description:
    'Обращения сервис-деска: с нарушенным SLA (sla=breached) или под угрозой, мои, открытые, поиск по теме.',
  examples: ['Какие тикеты нарушили SLA?', 'Найди обращение про доставку'],
  input: z
    .object({
      sla: z.enum(['breached', 'at_risk']).optional(),
      mine: z.boolean().optional(),
      open: z.boolean().optional(),
      q: z.string().trim().min(1).max(120).optional(),
      limit: z.number().int().min(1).max(25).optional(),
    })
    .strict(),
  request: (args) => ({
    path: '/service/tickets',
    query: {
      limit: String(args.limit ?? 15),
      ...(args.sla ? { sla: args.sla } : {}),
      ...(args.mine ? { assignee: 'me' } : {}),
      ...(args.open ? { status: 'new,open,pending' } : {}),
      ...(args.q ? { q: args.q } : {}),
    },
  }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const items = list(body['items']).map(record)
    const block = table(
      ru(ctx.locale, 'Обращения', 'Tickets'),
      [
        { key: 'subject', label: ru(ctx.locale, 'Тема', 'Subject'), unit: 'text' },
        { key: 'number', label: '№', unit: 'text' },
        { key: 'status', label: ru(ctx.locale, 'Статус', 'Status'), unit: 'text' },
        { key: 'priority', label: ru(ctx.locale, 'Приоритет', 'Priority'), unit: 'text' },
      ],
      items.map((ticket) => ({
        subject: str(ticket['subject']) ?? '—',
        number: num(ticket['number']) === null ? null : `#${num(ticket['number'])}`,
        status: str(ticket['status']),
        priority: str(ticket['priority']),
      })),
      {
        currency: null,
        total: body['nextCursor'] ? null : items.length,
        maxRows: args.limit ?? 15,
      },
    )
    if (body['nextCursor']) block.truncated = true
    return {
      blocks: [
        recordsFrom(
          block,
          'ticket',
          items.map((ticket) => str(ticket['id'])),
          (id) => `/service?ticket=${id}`,
        ),
      ],
      facts: [
        count(
          'tickets.found',
          ru(
            ctx.locale,
            args.sla === 'breached' ? 'Обращений с нарушенным SLA' : 'Обращений',
            args.sla === 'breached' ? 'Tickets breaching SLA' : 'Tickets',
          ),
          block.truncated ? null : items.length,
        ),
      ],
      // Subjects are customer text: only masked subjects reach the model, never descriptions.
      model: block.rows.map((row) => ({ ...row, subject: maskText(row['subject']) })),
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: block.truncated
        ? [ru(ctx.locale, 'Показаны первые обращения.', 'First tickets only.')]
        : [],
    }
  },
  limits: { maxRows: 25, timeoutMs: 8_000 },
}

const serviceSla: AskToolDefinition<{ days?: 7 | 30 | 90 }> = {
  name: 'service.sla',
  domain: 'service',
  kind: 'read',
  risk: 'T0',
  requires: ['service.read'],
  description:
    'Отчёт SLA сервис-деска за 7, 30 или 90 дней: создано, решено, открыто, нарушения первого ответа и решения.',
  examples: ['Сколько тикетов нарушили SLA за неделю?'],
  input: z
    .object({ days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional() })
    .strict(),
  request: (args) => ({ path: '/service/reports/sla', query: { days: String(args.days ?? 30) } }),
  project: (raw, _args, ctx) => {
    const body = record(raw)
    const first = record(body['firstResponse'])
    const resolution = record(body['resolution'])
    const breaches = (stats: Record<string, unknown>) => {
      const missed = num(stats['missed'])
      const breached = num(stats['breached'])
      return missed === null || breached === null ? null : missed + breached
    }
    const configured = body['slaConfigured'] === true
    const facts = [
      count(
        'sla.created',
        ru(ctx.locale, 'Создано обращений', 'Tickets created'),
        num(body['created']),
      ),
      count('sla.solved', ru(ctx.locale, 'Решено', 'Solved'), num(body['solved'])),
      count('sla.open', ru(ctx.locale, 'Открыто', 'Open'), num(body['open'])),
      count(
        'sla.first_breaches',
        ru(ctx.locale, 'Нарушений срока первого ответа', 'First-response breaches'),
        configured ? breaches(first) : null,
      ),
      count(
        'sla.resolution_breaches',
        ru(ctx.locale, 'Нарушений срока решения', 'Resolution breaches'),
        configured ? breaches(resolution) : null,
      ),
    ]
    return {
      blocks: [
        table(
          ru(ctx.locale, 'SLA сервис-деска', 'Service SLA'),
          [
            { key: 'metric', label: ru(ctx.locale, 'Показатель', 'Measure'), unit: 'text' },
            { key: 'value', label: ru(ctx.locale, 'Значение', 'Value'), unit: 'count' },
          ],
          facts.map((fact) => ({ metric: fact.label, value: fact.value })),
          { currency: null, total: facts.length, maxRows: 10 },
        ),
      ],
      facts,
      model: facts.map(({ label, value }) => ({ label, value })),
      rows: facts.length,
      truncated: body['truncated'] === true,
      limitations: [
        ...(configured
          ? []
          : [
              ru(
                ctx.locale,
                'Политика SLA не настроена: нарушения не считаются.',
                'No SLA policy: breaches are not counted.',
              ),
            ]),
        ...(body['truncated'] === true
          ? [
              ru(
                ctx.locale,
                'Отчёт построен по части обращений.',
                'Report covers part of the tickets.',
              ),
            ]
          : []),
      ],
    }
  },
  limits: { maxRows: 10, timeoutMs: 8_000 },
}

const LEAD_STATUS = ['new', 'assigned', 'accepted', 'rejected'] as const

const leadsList: AskToolDefinition<{ status?: (typeof LEAD_STATUS)[number]; limit?: number }> = {
  name: 'leads.list',
  domain: 'leads',
  kind: 'read',
  risk: 'T0',
  requires: ['leads.read'],
  description:
    'Входящие лиды из форм и каналов: источник, статус, ответственный. Можно отфильтровать по статусу.',
  examples: ['Сколько лидов без ответственного?'],
  input: z
    .object({
      status: z.enum(LEAD_STATUS).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  request: (args) => ({
    path: '/automation/leads',
    query: { limit: String(args.limit ?? 50), ...(args.status ? { status: args.status } : {}) },
  }),
  project: (raw, _args, ctx) => {
    const body = record(raw)
    const items = list(body['items']).map(record)
    const total = num(body['total'])
    const complete = total !== null && total <= items.length
    const block = table(
      ru(ctx.locale, 'Лиды', 'Leads'),
      [
        { key: 'name', label: ru(ctx.locale, 'Лид', 'Lead'), unit: 'text' },
        { key: 'source', label: ru(ctx.locale, 'Источник', 'Source'), unit: 'text' },
        { key: 'status', label: ru(ctx.locale, 'Статус', 'Status'), unit: 'text' },
        { key: 'owner', label: ru(ctx.locale, 'Ответственный', 'Owner'), unit: 'text' },
      ],
      items.map((lead) => ({
        name: str(lead['name']) ?? ru(ctx.locale, 'Без имени', 'No name'),
        source: str(lead['sourceName']),
        status: str(lead['status']),
        owner: lead['assigneeId']
          ? ru(ctx.locale, 'назначен', 'assigned')
          : ru(ctx.locale, 'нет', 'none'),
      })),
      { currency: null, total, maxRows: 15 },
    )
    const unassigned = items.filter(
      (lead) => !lead['assigneeId'] && lead['status'] !== 'rejected',
    ).length
    return {
      blocks: [
        recordsFrom(
          block,
          'lead',
          items.map((lead) => str(lead['id'])),
          () => '/agents',
        ),
      ],
      facts: [
        count('leads.total', ru(ctx.locale, 'Лидов', 'Leads'), total),
        // Counted over the rows the route returned; unknown when it returned only a page.
        count(
          'leads.unassigned',
          ru(ctx.locale, 'Лидов без ответственного', 'Unassigned leads'),
          complete ? unassigned : null,
        ),
      ],
      model: block.rows.map((row) => ({ ...row, name: maskText(row['name']) })),
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: complete
        ? []
        : [
            ru(
              ctx.locale,
              'Лидов больше, чем прочитано: число без ответственного неизвестно.',
              'More leads than read: unassigned count unknown.',
            ),
          ],
    }
  },
  limits: { maxRows: 50, timeoutMs: 8_000 },
}

const remindersList: AskToolDefinition<{ minDaysOverdue?: number; limit?: number }> = {
  name: 'reminders.list',
  domain: 'reminders',
  kind: 'read',
  risk: 'T0',
  requires: ['commerce.read'],
  description:
    'Просроченные счета клиентам: номер, покупатель, остаток к оплате, дней просрочки. Это долг клиентов, не выручка.',
  examples: ['Какие счета просрочены больше чем на 7 дней?'],
  input: z
    .object({
      minDaysOverdue: z.number().int().min(0).max(365).optional(),
      limit: z.number().int().min(1).max(25).optional(),
    })
    .strict(),
  request: () => ({ path: '/payment-reminders', query: {} }),
  project: (raw, args, ctx) => {
    const due = list(record(raw)['due'])
      .map(record)
      .filter((item) => (num(item['daysOverdue']) ?? 0) > (args.minDaysOverdue ?? 0) - 1)
    const currency = str(due[0]?.['currency']) ?? null
    const block = table(
      ru(ctx.locale, 'Просроченные счета', 'Overdue invoices'),
      [
        { key: 'buyer', label: ru(ctx.locale, 'Покупатель', 'Buyer'), unit: 'text' },
        { key: 'number', label: ru(ctx.locale, 'Счёт', 'Invoice'), unit: 'text' },
        { key: 'balance', label: ru(ctx.locale, 'К оплате', 'Balance due'), unit: 'money' },
        { key: 'days', label: ru(ctx.locale, 'Дней просрочки', 'Days overdue'), unit: 'days' },
      ],
      due.map((item) => ({
        buyer: str(item['buyerName']) ?? '—',
        number: num(item['number']) === null ? null : `№ ${num(item['number'])}`,
        balance: str(item['currency']) === currency ? num(item['balanceMinor']) : null,
        days: num(item['daysOverdue']),
      })),
      { currency, total: due.length, maxRows: args.limit ?? 15 },
    )
    return {
      blocks: [
        recordsFrom(
          block,
          'invoice',
          due.map((item) => str(item['invoiceId'])),
          () => '/money',
        ),
      ],
      facts: [
        count(
          'invoices.overdue',
          ru(ctx.locale, 'Просроченных счетов', 'Overdue invoices'),
          due.length,
        ),
      ],
      // Buyer names stay (owner decision); their e-mail addresses never reach the model.
      model: block.rows.map((row) => ({ ...row, buyer: maskText(row['buyer']) })),
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: [
        ru(
          ctx.locale,
          'Остаток к оплате — долг клиента, в выручку не входит.',
          'Balance due is customer debt, not revenue.',
        ),
      ],
    }
  },
  limits: { maxRows: 25, timeoutMs: 8_000 },
}

const reportsList: AskToolDefinition<Record<string, never>> = {
  name: 'reports.list',
  domain: 'reports',
  kind: 'read',
  risk: 'T0',
  requires: ['analytics.read'],
  description: 'Сохранённые отчёты кабинета: название, период, число показателей.',
  examples: ['Какие у нас есть отчёты?'],
  input: z.object({}).strict(),
  request: () => ({ path: '/metric-reports', query: {} }),
  project: (raw, _args, ctx) => {
    const reports = list(record(raw)['reports']).map(record)
    const block = table(
      ru(ctx.locale, 'Отчёты', 'Reports'),
      [
        { key: 'name', label: ru(ctx.locale, 'Отчёт', 'Report'), unit: 'text' },
        { key: 'days', label: ru(ctx.locale, 'Период, дн.', 'Period, days'), unit: 'days' },
        { key: 'widgets', label: ru(ctx.locale, 'Показателей', 'Metrics'), unit: 'count' },
      ],
      reports.map((report) => ({
        name: str(report['name']) ?? '—',
        days: num(report['days']),
        widgets: list(report['widgets']).length,
      })),
      { currency: null, total: reports.length, maxRows: 20 },
    )
    return {
      blocks: [block],
      facts: [count('reports.total', ru(ctx.locale, 'Отчётов', 'Reports'), reports.length)],
      model: block.rows,
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: [],
    }
  },
  limits: { maxRows: 20, timeoutMs: 8_000 },
}

const SOURCE_STATUS: Record<string, { ru: string; en: string }> = {
  healthy: { ru: 'работает', en: 'healthy' },
  delayed: { ru: 'с задержкой', en: 'delayed' },
  degraded: { ru: 'с ограничениями', en: 'degraded' },
  error: { ru: 'ошибка', en: 'error' },
  action_required: { ru: 'нужно действие', en: 'action required' },
  pending: { ru: 'ждёт первой загрузки', en: 'awaiting first sync' },
}

const sourcesList: AskToolDefinition<Record<string, never>> = {
  name: 'sources.list',
  domain: 'sources',
  kind: 'read',
  risk: 'T0',
  requires: ['integrations.read'],
  description:
    'Подключённые источники данных: состояние, последняя синхронизация, отставание, число записей.',
  examples: ['Все ли источники синхронизированы?'],
  input: z.object({}).strict(),
  request: () => ({ path: '/connections', query: {} }),
  project: (raw, _args, ctx) => {
    const connections = list(record(raw)['connections']).map(record)
    const block = table(
      ru(ctx.locale, 'Источники', 'Sources'),
      [
        { key: 'name', label: ru(ctx.locale, 'Источник', 'Source'), unit: 'text' },
        { key: 'status', label: ru(ctx.locale, 'Состояние', 'Status'), unit: 'text' },
        { key: 'synced', label: ru(ctx.locale, 'Синхронизация', 'Last sync'), unit: 'text' },
        { key: 'records', label: ru(ctx.locale, 'Записей', 'Records'), unit: 'count' },
      ],
      connections.map((connection) => {
        const status = str(connection['status']) ?? ''
        return {
          name: str(connection['displayName']) ?? '—',
          status:
            connection['stale'] === true
              ? ru(ctx.locale, 'отстаёт', 'stale')
              : (SOURCE_STATUS[status]?.[ctx.locale] ?? status),
          synced: localTime(connection['lastSyncAt'], ctx.locale),
          records: num(connection['recordCount']),
        }
      }),
      { currency: null, total: connections.length, maxRows: 20 },
    )
    const problems = connections.filter(
      (connection) =>
        connection['stale'] === true ||
        !['healthy', 'connected', 'active'].includes(String(connection['status'])),
    ).length
    return {
      blocks: [block],
      facts: [
        count('sources.total', ru(ctx.locale, 'Источников', 'Sources'), connections.length),
        count(
          'sources.problems',
          ru(ctx.locale, 'С задержкой или ошибкой', 'Delayed or failing'),
          problems,
        ),
      ],
      model: block.rows,
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: [
        ru(
          ctx.locale,
          'Работающее подключение не доказывает полноту данных.',
          'A healthy connection does not prove complete data.',
        ),
      ],
    }
  },
  limits: { maxRows: 20, timeoutMs: 8_000 },
}

/** Paid revenue split by channel through the analytics explorer's own breakdown. */
const marketingChannels: AskToolDefinition<{ period?: AskPeriodArg }> = {
  name: 'marketing.channels',
  domain: 'marketing',
  kind: 'read',
  risk: 'T0',
  requires: ['analytics.read'],
  description:
    'Оплаченная выручка по каналам привлечения за период и доля каждого канала; сравнение с прошлым периодом.',
  examples: ['Какая доля оплат пришла из Яндекс Директа?', 'Какой канал приносит больше денег?'],
  input: z.object({ period: periodSchema.optional() }).strict(),
  request: (args, ctx) => ({
    path: '/analytics/metrics/verified_paid_revenue/records',
    query: { groupBy: 'channel', limit: '1', ...periodQuery(args.period, ctx.at) },
  }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const metric = record(body['metric'])
    const currency = str(metric['currency'])
    const total = num(record(body['total'])['value'])
    const buckets = list(body['breakdown'])
      .map(record)
      .sort((a, b) => (num(b['value']) ?? 0) - (num(a['value']) ?? 0))
    const channel = (key: string | null) =>
      key === 'unattributed' ? ru(ctx.locale, 'Канал не определён', 'Unattributed') : (key ?? '—')
    const block = table(
      ru(ctx.locale, 'Оплаты по каналам', 'Payments by channel'),
      [
        { key: 'channel', label: ru(ctx.locale, 'Канал', 'Channel'), unit: 'text' },
        {
          key: 'paid',
          label: ru(ctx.locale, 'Оплачено', 'Paid'),
          unit: 'money',
          revenueType: 'VERIFIED_PAID_REVENUE',
        },
        { key: 'share', label: ru(ctx.locale, 'Доля', 'Share'), unit: 'ratio' },
        {
          key: 'previous',
          label: ru(ctx.locale, 'Прошлый период', 'Previous period'),
          unit: 'money',
          revenueType: 'VERIFIED_PAID_REVENUE',
        },
      ],
      buckets.map((bucket) => {
        const value = num(bucket['value'])
        return {
          channel: channel(str(bucket['key'])),
          paid: value,
          share: value === null || total === null || total === 0 ? null : value / total,
          previous: num(bucket['comparisonValue']),
        }
      }),
      { currency, total: buckets.length, maxRows: 15 },
    )
    const period = periodOf(record(body['metric'])['period'], periodDays(args.period))
    return {
      blocks: [block],
      facts: [
        {
          key: 'verified_paid_revenue',
          label: metricLabel('verified_paid_revenue', ctx.locale),
          value: total,
          unit: 'money',
          currency,
          revenueType: 'VERIFIED_PAID_REVENUE',
          ...(period ? { period } : {}),
        },
        ...block.rows.slice(0, 6).map((row, index) => ({
          key: `channel.${index}.share`,
          label: ru(
            ctx.locale,
            `Доля оплат: ${row['channel']}`,
            `Payment share: ${row['channel']}`,
          ),
          value: row['share'] as number | null,
          unit: 'ratio' as const,
          currency: null,
        })),
      ],
      model: block.rows,
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: [
        ...(buckets.some((bucket) => bucket['key'] === 'unattributed')
          ? [
              ru(
                ctx.locale,
                'Часть оплат без известного канала.',
                'Some payments have no known channel.',
              ),
            ]
          : []),
        ...(num(record(body['total'])['unknownAmountRows'])
          ? [ru(ctx.locale, 'У части оплат нет суммы.', 'Some payments have no amount.')]
          : []),
      ],
    }
  },
  limits: { maxRows: 15, timeoutMs: 8_000 },
}

/** The largest single payments with the payer's name: a ranking of payments, not of clients. */
const paymentsTop: AskToolDefinition<{ period?: AskPeriodArg; limit?: number }> = {
  name: 'payments.top',
  domain: 'money',
  kind: 'read',
  risk: 'T0',
  requires: ['analytics.read'],
  description:
    'Крупнейшие подтверждённые оплаты за период с именем плательщика (кто платит больше всех).',
  examples: ['Кто из клиентов платит больше всех за полгода?'],
  input: z
    .object({ period: periodSchema.optional(), limit: z.number().int().min(1).max(25).optional() })
    .strict(),
  request: (args, ctx) => ({
    path: '/analytics/metrics/verified_paid_revenue/records',
    query: {
      groupBy: 'connection',
      sort: '-amount',
      limit: String(args.limit ?? 10),
      ...periodQuery(args.period, ctx.at),
    },
  }),
  project: (raw, args, ctx) => {
    const body = record(raw)
    const currency = str(record(body['metric'])['currency'])
    const records = list(body['records'])
      .map(record)
      .filter((item) => item['contribution'] === 'included')
      .slice(0, args.limit ?? 10)
    const block = table(
      ru(ctx.locale, 'Крупнейшие оплаты', 'Largest payments'),
      [
        { key: 'payer', label: ru(ctx.locale, 'Плательщик', 'Payer'), unit: 'text' },
        { key: 'date', label: ru(ctx.locale, 'Дата', 'Date'), unit: 'text' },
        {
          key: 'amount',
          label: ru(ctx.locale, 'Сумма', 'Amount'),
          unit: 'money',
          revenueType: 'VERIFIED_PAID_REVENUE',
        },
      ],
      records.map((item) => ({
        payer: str(item['label']) ?? ru(ctx.locale, 'Плательщик не указан', 'Payer unknown'),
        date: day(item['occurredAt']),
        amount: str(item['currency']) === currency ? num(item['amountMinor']) : null,
      })),
      { currency, total: num(record(body['total'])['rows']), maxRows: args.limit ?? 10 },
    )
    return {
      blocks: [block],
      facts: [
        {
          key: 'verified_paid_revenue',
          label: metricLabel('verified_paid_revenue', ctx.locale),
          value: num(record(body['total'])['value']),
          unit: 'money',
          currency,
          revenueType: 'VERIFIED_PAID_REVENUE',
        },
        count(
          'payments.rows',
          ru(ctx.locale, 'Оплат за период', 'Payments in the period'),
          num(record(body['total'])['rows']),
        ),
      ],
      model: block.rows.map((row) => ({ ...row, payer: maskText(row['payer']) })),
      rows: block.rows.length,
      truncated: block.truncated,
      limitations: [
        ru(
          ctx.locale,
          'Это отдельные крупнейшие оплаты, а не сумма по каждому клиенту.',
          'These are the largest single payments, not per-client totals.',
        ),
      ],
    }
  },
  limits: { maxRows: 25, timeoutMs: 8_000 },
}

const salesForecast: AskToolDefinition<Record<string, never>> = {
  name: 'sales.forecast',
  domain: 'deals',
  kind: 'read',
  risk: 'T0',
  requires: ['analytics.read', 'crm.read'],
  description:
    'Прогноз по открытым сделкам: число, взвешенная по вероятности сумма, разбивка по категориям прогноза. Это ожидаемые деньги, не оплаты.',
  examples: ['Выполним ли план продаж в этом месяце?', 'Сколько принесут открытые сделки?'],
  input: z.object({}).strict(),
  request: () => ({ path: '/crm/deal-forecast', query: {} }),
  project: (raw, _args, ctx) => {
    const body = record(raw)
    const totals = record(body['totals'])
    const currency = str(body['currency'])
    const categories = record(totals['byCategory'])
    const block = table(
      ru(ctx.locale, 'Прогноз по сделкам', 'Deal forecast'),
      [
        { key: 'category', label: ru(ctx.locale, 'Категория', 'Category'), unit: 'text' },
        { key: 'deals', label: ru(ctx.locale, 'Сделок', 'Deals'), unit: 'count' },
        {
          key: 'amount',
          label: ru(ctx.locale, 'Сумма сделок', 'Deal value'),
          unit: 'money',
          revenueType: 'EXPECTED_REVENUE',
        },
      ],
      Object.entries(categories).map(([key, value]) => ({
        category: key,
        deals: num(record(value)['deals']),
        amount: num(record(value)['amountMinor']),
      })),
      { currency, total: Object.keys(categories).length, maxRows: 10 },
    )
    return {
      blocks: [block],
      facts: [
        count(
          'forecast.open',
          ru(ctx.locale, 'Открытых сделок', 'Open deals'),
          num(totals['openDeals']),
        ),
        {
          key: 'forecast.weighted',
          label: ru(ctx.locale, 'Взвешенный прогноз', 'Weighted forecast'),
          value: num(totals['weightedMinor']),
          unit: 'money',
          currency,
          revenueType: 'EXPECTED_REVENUE',
          trust: trustOf(totals['weightedTrust']),
        },
      ],
      model: {
        open: num(totals['openDeals']),
        weightedMinor: num(totals['weightedMinor']),
        categories: block.rows,
      },
      rows: block.rows.length,
      truncated: false,
      limitations: [
        ru(
          ctx.locale,
          'Прогноз — ожидаемые деньги, не оплаты.',
          'A forecast is expected money, not payments.',
        ),
        ...(num(totals['withoutProbability'])
          ? [
              ru(
                ctx.locale,
                'Часть сделок без вероятности не взвешена.',
                'Some deals without probability are not weighted.',
              ),
            ]
          : []),
      ],
    }
  },
  limits: { maxRows: 10, timeoutMs: 8_000 },
}

const PLAN_LABEL: Record<string, { ru: string; en: string; unit: AskBlockUnit }> = {
  won_amount: { ru: 'Сумма выигранных сделок', en: 'Won deal value', unit: 'money' },
  won_count: { ru: 'Выигранных сделок', en: 'Won deals', unit: 'count' },
  new_deals: { ru: 'Новых сделок', en: 'New deals', unit: 'count' },
  tasks_done: { ru: 'Выполненных задач', en: 'Tasks done', unit: 'count' },
}

const salesPlans: AskToolDefinition<{ month?: string }> = {
  name: 'sales.plans',
  domain: 'deals',
  kind: 'read',
  risk: 'T0',
  requires: ['sales.read'],
  description:
    'План продаж и факт за месяц (YYYY-MM, по умолчанию текущий): цель, факт, выполнение по команде и менеджерам.',
  examples: ['Выполним ли план продаж в этом месяце?'],
  input: z
    .object({
      month: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .optional(),
    })
    .strict(),
  request: (args) => ({ path: '/sales-plans', query: args.month ? { period: args.month } : {} }),
  project: (raw, _args, ctx) => {
    const body = record(raw)
    const currency = str(body['currency'])
    const team = record(body['team'])
    const plans = Object.entries(record(team['plans']))
    const facts: AskFactInput[] = []
    const rows = plans.map(([metric, value]) => {
      const plan = record(value)
      const meta = PLAN_LABEL[metric] ?? { ru: metric, en: metric, unit: 'count' as const }
      const label = meta[ctx.locale]
      const unit = meta.unit
      facts.push(
        {
          key: `plan.${metric}.target`,
          label: ru(ctx.locale, `План: ${label}`, `Target: ${label}`),
          value: num(plan['target']),
          unit,
          currency: unit === 'money' ? currency : null,
          ...(unit === 'money' ? { revenueType: 'DEAL_VALUE' as const } : {}),
        },
        {
          key: `plan.${metric}.actual`,
          label: ru(ctx.locale, `Факт: ${label}`, `Actual: ${label}`),
          value: num(plan['actual']),
          unit,
          currency: unit === 'money' ? currency : null,
          ...(unit === 'money' ? { revenueType: 'DEAL_VALUE' as const } : {}),
        },
        {
          key: `plan.${metric}.progress`,
          label: ru(ctx.locale, `Выполнение: ${label}`, `Progress: ${label}`),
          value: num(plan['progress']),
          unit: 'ratio',
          currency: null,
        },
      )
      return {
        metric: label,
        target: num(plan['target']),
        actual: num(plan['actual']),
        progress: num(plan['progress']),
        unit,
      }
    })
    const block = table(
      ru(
        ctx.locale,
        `План и факт · ${str(body['period']) ?? ''}`.trim(),
        `Plan vs actual · ${str(body['period']) ?? ''}`.trim(),
      ),
      [
        { key: 'metric', label: ru(ctx.locale, 'Показатель', 'Measure'), unit: 'text' },
        { key: 'progress', label: ru(ctx.locale, 'Выполнение', 'Progress'), unit: 'ratio' },
      ],
      rows.map((row) => ({ metric: row.metric, progress: row.progress })),
      { currency: null, total: rows.length, maxRows: 10 },
    )
    return {
      blocks: rows.length ? [block] : [],
      facts,
      model: rows,
      rows: rows.length,
      truncated: false,
      limitations: rows.length
        ? []
        : [ru(ctx.locale, 'План на этот месяц не задан.', 'No plan is set for this month.')],
    }
  },
  limits: { maxRows: 10, timeoutMs: 8_000 },
}

const dealsPipelines: AskToolDefinition<Record<string, never>> = {
  name: 'deals.pipelines',
  domain: 'deals',
  kind: 'read',
  risk: 'T0',
  requires: ['crm.read'],
  description: 'Воронки и этапы CRM AERA: названия этапов по порядку.',
  examples: ['Какие этапы в воронке?'],
  input: z.object({}).strict(),
  request: () => ({ path: '/crm/pipelines', query: {} }),
  project: (raw, _args, ctx) => {
    const pipelines = list(record(raw)['pipelines']).map(record)
    const rows = pipelines.flatMap((pipeline) =>
      list(pipeline['stages'])
        .map(record)
        .map((stage) => ({
          pipeline: str(pipeline['name']) ?? '—',
          stage: str(stage['name']) ?? '—',
        })),
    )
    return {
      blocks: [
        table(
          ru(ctx.locale, 'Этапы воронок', 'Pipeline stages'),
          [
            { key: 'stage', label: ru(ctx.locale, 'Этап', 'Stage'), unit: 'text' },
            { key: 'pipeline', label: ru(ctx.locale, 'Воронка', 'Pipeline'), unit: 'text' },
          ],
          rows,
          { currency: null, total: rows.length, maxRows: 40 },
        ),
      ],
      facts: [],
      model: rows,
      rows: rows.length,
      truncated: false,
      limitations: [],
    }
  },
  limits: { maxRows: 40, timeoutMs: 8_000 },
}

export const ASK_AGENT_TOOLS: readonly AskToolDefinition<never>[] = [
  metricsValues,
  revenueSummary,
  metricsBreakdown,
  recordsSearch,
  recordsGet,
  recordsFunnel,
  dealsStale,
  tasksList,
  tasksAnalytics,
  inboxList,
  calendarEvents,
  serviceTickets,
  serviceSla,
  leadsList,
  remindersList,
  reportsList,
  sourcesList,
  marketingChannels,
  paymentsTop,
  salesForecast,
  salesPlans,
  dealsPipelines,
] as unknown as readonly AskToolDefinition<never>[]

export function askTool(name: string): AskToolDefinition<Record<string, unknown>> | null {
  return (
    (ASK_AGENT_TOOLS.find((tool) => tool.name === name) as
      AskToolDefinition<Record<string, unknown>> | undefined) ?? null
  )
}

/** A role may call a tool only when it holds every permission the tool's route checks. */
export function toolPermitted(tool: Pick<AskToolDefinition, 'requires'>, role: WorkspaceRole) {
  return tool.requires.every((permission) => workspaceRoleHasPermission(role, permission))
}

/** Tools the model may see for this role (and optionally only these domains). */
export function permittedTools(
  role: WorkspaceRole,
  domains?: readonly AskToolDomain[],
): AskToolDefinition<Record<string, unknown>>[] {
  return (ASK_AGENT_TOOLS as unknown as AskToolDefinition<Record<string, unknown>>[]).filter(
    (tool) => toolPermitted(tool, role) && (!domains || domains.includes(tool.domain)),
  )
}
