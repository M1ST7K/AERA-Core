import type {
  AskAeraLocale,
  AskBlockDto,
  AskBlockPeriodDto,
  AskBlockRevenueType,
  AskBlockTrust,
  AskBlockUnit,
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
import { analysisPin, blockPeriod, delta } from './blocks'

/**
 * Ask agent tool registry (ADR-025, plan §2.2). Every tool is a read of an EXISTING cabinet route:
 * the executor calls the route in-process with the asker's own bearer, so the route's role,
 * record-scope, entitlement and validation checks apply unchanged. `requires` mirrors the route's
 * own gate and is kept equal to it by the parity test; the model only ever sees tools its role
 * may call. No write tool exists in this phase.
 */

export type AskToolDomain = 'money' | 'deals' | 'tasks'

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
      blocks: [block],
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
      blocks: [block],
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
