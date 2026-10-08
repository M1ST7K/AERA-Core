import type { Connection, MetricResult, TrustClass } from '@aera/domain'
import type { MetricKey } from '@aera/metrics'
import { selectHomeKpis, type WorkspaceAnalysis } from '@aera/semantic-layer'

type Insight = WorkspaceAnalysis['insights'][number]

/**
 * Russian Telegram texts built from the semantic layer. Every number here comes from the
 * deterministic analysis; nothing is estimated or invented. Output is Telegram HTML.
 */

export const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')

export const METRIC_LABELS: Partial<Record<MetricKey, string>> = {
  sessions: 'Визиты на сайт',
  new_intents: 'Новые обращения',
  leads: 'Заявки',
  qualified_leads: 'Квалифицированные заявки',
  committed_outcomes: 'Подтверждённые сделки',
  completed_outcomes: 'Завершённые сделки',
  cancelled_outcomes: 'Отмены',
  lost_outcomes: 'Проигранные сделки',
  verified_paid_revenue: 'Оплаченная выручка',
  refunded_revenue: 'Возвраты',
  net_verified_revenue: 'Чистая выручка',
  expected_revenue: 'Сделки в работе (сумма)',
  committed_revenue: 'Выигранные сделки без оплаты (сумма)',
  attributed_verified_revenue: 'Выручка с известным источником',
  repeat_customer_rate: 'Доля повторных клиентов',
  customers: 'Клиенты',
  avg_verified_revenue_per_completed: 'Средний чек (оплачено)',
  lead_to_committed_rate: 'Конверсия в подтверждение',
  committed_to_completed_rate: 'Доведение до результата',
  lead_to_completed_rate: 'Конверсия обращений',
  cancellation_rate: 'Доля отмен',
  outcome_attribution_coverage: 'Покрытие атрибуции (сделки)',
  revenue_attribution_coverage: 'Покрытие атрибуции выручки',
}

const HOW: Partial<Record<MetricKey, string>> = {
  new_intents: 'новые обращения, заявки и сделки, созданные за период',
  completed_outcomes: 'сделки, созданные за период и дошедшие до успешного этапа',
  lost_outcomes: 'сделки, созданные за период и закрытые как проигранные',
  verified_paid_revenue: 'только подтверждённые оплаты из платёжного источника',
  expected_revenue: 'сумма открытых сделок, созданных за период',
  committed_revenue: 'сумма выигранных сделок, по которым нет подтверждённой оплаты',
  lead_to_completed_rate: 'завершённые сделки ÷ новые обращения',
  cancellation_rate: 'отменённые сделки ÷ все сделки периода',
  avg_verified_revenue_per_completed: 'оплаченная выручка ÷ завершённые сделки',
  customers: 'число клиентов в источниках на конец периода',
}

const UNAVAILABLE: Record<NonNullable<MetricResult['unavailableReason']>, string> = {
  SOURCE_NOT_CONNECTED: 'нет подключённого источника с такими данными',
  CAPABILITY_MISSING: 'подключённые источники не передают эти данные',
  AWAITING_FIRST_SYNC: 'ждём первую синхронизацию',
  INSUFFICIENT_DATA: 'данных пока недостаточно',
  MAPPING_REQUIRED: 'нужно сопоставить этапы или поля',
  SPEND_SOURCE_NOT_CONNECTED: 'не подключён источник расходов',
}

const TRUST: Record<TrustClass, string> = {
  VERIFIED: 'подтверждено источником',
  OBSERVED: 'наблюдение по данным источника',
  ESTIMATED: 'оценка',
  ATTRIBUTED: 'с атрибуцией по точным идентификаторам',
  DERIVED: 'расчётный показатель',
  DEGRADED: 'данные неполные — проверьте источники',
  UNAVAILABLE: 'недоступно',
}

const CONNECTION_STATUS: Record<string, string> = {
  healthy: 'в порядке',
  syncing: 'синхронизируется',
  degraded: 'работает с ошибками',
  action_required: 'нужно действие',
  rate_limited: 'превышен лимит запросов',
  disconnected: 'отключён',
  pending: 'ожидает первой синхронизации',
}

export function connectionStatusLabel(status: string): string {
  return CONNECTION_STATUS[status] ?? status
}

const number = (value: number, digits = 0) =>
  new Intl.NumberFormat('ru-RU', { maximumFractionDigits: digits }).format(value)

export function formatValue(metric: Pick<MetricResult, 'value' | 'unit' | 'currency'>): string {
  if (metric.value === null) return '—'
  if (metric.unit === 'money') {
    const major = metric.value / 100
    const currency = metric.currency ?? 'RUB'
    if (Math.abs(major) >= 1_000_000)
      return `${number(major / 1_000_000, 1)} млн ${currency === 'RUB' ? '₽' : currency}`
    return `${number(major)} ${currency === 'RUB' ? '₽' : currency}`
  }
  if (metric.unit === 'ratio') return `${number(metric.value * 100, 1)}%`
  return number(metric.value, 1)
}

/** Relative change for counts and money, percentage points for ratios. */
export function formatChange(
  current: Pick<MetricResult, 'value' | 'unit'>,
  previous: Pick<MetricResult, 'value'> | undefined,
): string | null {
  if (current.value === null || previous?.value === null || previous === undefined) return null
  if (current.unit === 'ratio') {
    const pp = (current.value - previous.value!) * 100
    if (Math.abs(pp) < 0.05) return 'без изменений'
    return `${pp > 0 ? '+' : '−'}${number(Math.abs(pp), 1)} п.п.`
  }
  if (previous.value === 0) return null
  const rel = (current.value - previous.value!) / Math.abs(previous.value!)
  if (Math.abs(rel) < 0.005) return 'без изменений'
  return `${rel > 0 ? '+' : '−'}${number(Math.abs(rel) * 100)}%`
}

const percent = (params: Insight['params']) => escapeHtml(params['percent'] ?? '')

/** One sentence per insight. Wording mirrors the desktop messages; contribution ≠ cause. */
export function describeInsight(insight: Insight): string {
  const p = insight.params
  switch (insight.type) {
    case 'REVENUE_DROP':
      return `Оплаченная выручка снизилась на ${percent(p)}%`
    case 'LEAD_TO_OUTCOME_DROP':
      return `Конверсия обращений снизилась на ${percent(p)}%`
    case 'OUTCOME_COMPLETION_DROP':
      return `Доля доведённых до результата сделок снизилась на ${percent(p)}%`
    case 'AVERAGE_VALUE_DROP':
      return `Средний чек снизился на ${percent(p)}%`
    case 'CANCELLATION_SPIKE':
      return `Доля отмен выросла на ${percent(p)}%`
    case 'COMPLETED_OUTCOMES_DROP':
      return `Завершённых сделок стало меньше на ${percent(p)}%`
    case 'NEW_INTENTS_DROP':
      return `Новых обращений стало меньше на ${percent(p)}%`
    case 'SOURCE_QUALITY_GAP':
      return `Канал «${escapeHtml(p['channel'])}» конвертирует хуже среднего: ${escapeHtml(p['rate'])}% против ${escapeHtml(p['overall'])}%`
    case 'ATTRIBUTION_COVERAGE_LOW':
      return `Источник известен только для ${percent(p)}% выручки`
    case 'CONNECTION_STALE':
      return `Данные устарели: ${escapeHtml(p['connections'])}`
    case 'SCHEMA_MAPPING_BROKEN':
      return `Нарушено сопоставление данных (${escapeHtml(p['count'])})`
    case 'UNMATCHED_PAYMENT_SPIKE':
      return `Оплаты без связанной сделки: ${escapeHtml(p['count'])}`
    case 'CROSS_SOURCE_CONFLICT_SPIKE':
      return `Расхождений между системами: ${escapeHtml(p['count'])}`
  }
}

const SEVERITY_ICON: Record<Insight['severity'], string> = {
  critical: '🔴',
  warning: '🟠',
  info: '🔵',
}

const rank = (insight: Insight) =>
  (insight.severity === 'critical' ? 2 : insight.severity === 'warning' ? 1 : 0) * 10 +
  Math.min(9, Math.abs(insight.magnitude ?? 0) * 10)

export function topInsights(insights: readonly Insight[], limit = 3): Insight[] {
  return [...insights].sort((a, b) => rank(b) - rank(a)).slice(0, limit)
}

export function insightLines(insights: readonly Insight[]): string[] {
  return insights.map((insight, index) => {
    const degraded = insight.trust === 'DEGRADED' ? ' <i>(данные неполные)</i>' : ''
    return `${index + 1}. ${SEVERITY_ICON[insight.severity]} ${describeInsight(insight)}${degraded}`
  })
}

function metricLine(
  key: MetricKey,
  analysis: Pick<WorkspaceAnalysis, 'current' | 'comparison'>,
): string {
  const metric = analysis.current.metrics[key]
  const label = escapeHtml(METRIC_LABELS[key] ?? key)
  if (metric.value === null) {
    const reason = metric.unavailableReason ? UNAVAILABLE[metric.unavailableReason] : 'нет данных'
    return `• ${label}: — <i>(${escapeHtml(reason)})</i>`
  }
  const change = formatChange(metric, analysis.comparison.metrics[key])
  return `• ${label}: <b>${escapeHtml(formatValue(metric))}</b>${change ? ` (${escapeHtml(change)})` : ''}`
}

export function dataStateLine(connections: readonly Connection[]): string {
  const active = connections.filter((c) => c.health.status !== 'disconnected')
  if (active.length === 0) return '⚪ Источники пока не подключены.'
  const broken = active.filter((c) =>
    ['degraded', 'action_required', 'rate_limited'].includes(c.health.status),
  )
  if (broken.length === 0) return '✅ Все источники в порядке.'
  return `⚠️ Требуют внимания: ${broken
    .map(
      (c) => `${escapeHtml(c.displayName)} — ${escapeHtml(connectionStatusLabel(c.health.status))}`,
    )
    .join('; ')}. Цифры по ним могут быть неполными.`
}

export type DigestOptions = { kpis: readonly MetricKey[]; periodLabel: string }

/**
 * The morning digest: what changed first, then the key numbers with their change, then whether
 * the data behind them can be trusted.
 */
export function composeDigest(analysis: WorkspaceAnalysis, options: DigestOptions): string {
  const top = topInsights(analysis.insights)
  const parts = [
    `<b>Доброе утро · ${escapeHtml(analysis.workspace.name)}</b>`,
    `<i>${escapeHtml(options.periodLabel)}</i>`,
    '',
    '<b>Главное</b>',
    ...(top.length ? insightLines(top) : ['Значимых изменений не найдено.']),
    '',
    '<b>Показатели</b>',
    ...options.kpis.map((key) => metricLine(key, analysis)),
    '',
    dataStateLine(analysis.connections),
    '',
    '<i>Спросите меня текстом, например: «что с конверсией за месяц?»</i>',
  ]
  return parts.join('\n')
}

export function composeSummary(analysis: WorkspaceAnalysis): string {
  return [
    `<b>${escapeHtml(analysis.workspace.name)} · за 7 дней</b>`,
    '',
    ...selectHomeKpis(analysis.connections).map((key) => metricLine(key, analysis)),
    '',
    dataStateLine(analysis.connections),
  ].join('\n')
}

export function composeInsightList(analysis: WorkspaceAnalysis): string {
  const top = topInsights(analysis.insights, 5)
  return [
    '<b>Что изменилось</b>',
    '',
    ...(top.length ? insightLines(top) : ['Значимых изменений за период не найдено.']),
  ].join('\n')
}

export function composeSources(connections: readonly Connection[]): string {
  const active = connections.filter((c) => c.health.status !== 'disconnected')
  const lines = active.map(
    (c) => `• ${escapeHtml(c.displayName)} — ${escapeHtml(connectionStatusLabel(c.health.status))}`,
  )
  return [
    '<b>Источники данных</b>',
    '',
    ...(lines.length ? lines : ['Источники пока не подключены.']),
  ].join('\n')
}

export function composeSignalAlert(workspaceName: string, insights: readonly Insight[]): string {
  return [
    `<b>⚠️ AERA заметила изменения · ${escapeHtml(workspaceName)}</b>`,
    '',
    ...insightLines(insights),
    '',
    '<i>Это наблюдение по данным, а не доказанная причина. Подробности — в AERA.</i>',
  ].join('\n')
}

// ---------------------------------------------------------------------------------------------
// Questions. The interpreter only chooses a metric and a period; numbers always come from the
// semantic layer. An AI interpreter can replace `interpretQuestion` behind the same type later.
// ---------------------------------------------------------------------------------------------

export type QuestionIntent =
  | { kind: 'metric'; metric: MetricKey; days: number; periodLabel: string }
  | { kind: 'changes'; days: number; periodLabel: string }
  | { kind: 'sources' }

const TOPICS: Array<[RegExp, MetricKey | 'changes' | 'sources' | 'revenue']> = [
  [/(что\s+(изменил|случил|происход)|почему|главн|сигнал|инсайт|проблем)/, 'changes'],
  [/(источник|интеграц|синхрон|подключ|amo|crm|срм|данные\s+обнов)/, 'sources'],
  [/(конверси)/, 'lead_to_completed_rate'],
  [/(отмен)/, 'cancellation_rate'],
  [/(проигр|отказ|слил)/, 'lost_outcomes'],
  [/(средн\w*\s+чек|чек)/, 'avg_verified_revenue_per_completed'],
  [/(в\s+работе|воронк|открыт\w*\s+сдел|пайплайн)/, 'expected_revenue'],
  [/(выручк|оборот|продал\w*\s+на|денег|деньги)/, 'revenue'],
  [/(сдел|продаж|выигр)/, 'completed_outcomes'],
  [/(заяв|обращ|лид)/, 'new_intents'],
  [/(клиент)/, 'customers'],
]

function periodOf(text: string): { days: number; periodLabel: string } {
  const n = text.match(/(\d{1,3})\s*(дн|день|дня)/)
  if (n) {
    const days = Math.min(365, Math.max(1, Number(n[1])))
    return { days, periodLabel: `за ${days} дн.` }
  }
  if (/(сегодня|вчера|сутк)/.test(text)) return { days: 1, periodLabel: 'за последние сутки' }
  if (/квартал/.test(text)) return { days: 90, periodLabel: 'за 90 дней' }
  if (/(месяц|30)/.test(text)) return { days: 30, periodLabel: 'за 30 дней' }
  if (/год/.test(text)) return { days: 365, periodLabel: 'за 365 дней' }
  return { days: 7, periodLabel: 'за 7 дней' }
}

export function interpretQuestion(input: string): QuestionIntent | null {
  const text = input.toLowerCase().replaceAll('ё', 'е')
  const topic = TOPICS.find(([pattern]) => pattern.test(text))?.[1]
  if (!topic) return null
  if (topic === 'sources') return { kind: 'sources' }
  const period = periodOf(text)
  if (topic === 'changes') return { kind: 'changes', ...period }
  // "Revenue" resolves to the best revenue the workspace can support at answer time.
  return {
    kind: 'metric',
    metric: topic === 'revenue' ? 'verified_paid_revenue' : topic,
    ...period,
  }
}

export const QUESTION_HELP = [
  'Я пока понимаю вопросы о выручке, сделках, конверсии, отменах, проигранных сделках, обращениях, клиентах, источниках данных и о том, что изменилось.',
  '',
  'Например: «сколько сделок за месяц», «что с конверсией за 30 дней», «что изменилось за неделю».',
].join('\n')

function revenueMetric(analysis: WorkspaceAnalysis): MetricKey {
  const paid = analysis.current.metrics.verified_paid_revenue
  return paid.availability === 'unavailable' ? 'committed_revenue' : 'verified_paid_revenue'
}

/** Answers with the number, its change, how it is calculated and how far it can be trusted. */
export function answerMetric(
  analysis: WorkspaceAnalysis,
  intent: Extract<QuestionIntent, { kind: 'metric' }>,
): string {
  const key = intent.metric === 'verified_paid_revenue' ? revenueMetric(analysis) : intent.metric
  const metric = analysis.current.metrics[key]
  const label = escapeHtml(METRIC_LABELS[key] ?? key)
  const lines = [`<b>${label} ${escapeHtml(intent.periodLabel)}</b>`]
  if (metric.value === null) {
    const reason = metric.unavailableReason ? UNAVAILABLE[metric.unavailableReason] : 'нет данных'
    lines.push('', `Не могу ответить: ${escapeHtml(reason)}.`)
    return lines.join('\n')
  }
  const previous = analysis.comparison.metrics[key]
  const change = formatChange(metric, previous)
  lines.push(
    '',
    `<b>${escapeHtml(formatValue(metric))}</b>${
      previous?.value !== null && previous !== undefined
        ? ` — было ${escapeHtml(formatValue(previous))}${change ? ` (${escapeHtml(change)})` : ''}`
        : ''
    }`,
    '',
    `Как посчитано: ${escapeHtml(HOW[key] ?? 'по единой модели метрик AERA')}.`,
    `Надёжность: ${escapeHtml(TRUST[metric.trust])}.`,
  )
  if (key === 'committed_revenue')
    lines.push('<i>Это сумма сделок из CRM, а не подтверждённые оплаты.</i>')
  return lines.join('\n')
}

export function answerChanges(analysis: WorkspaceAnalysis, periodLabel: string): string {
  const top = topInsights(analysis.insights, 5)
  return [
    `<b>Что изменилось ${escapeHtml(periodLabel)}</b>`,
    '',
    ...(top.length ? insightLines(top) : ['Значимых изменений не найдено.']),
    '',
    dataStateLine(analysis.connections),
  ].join('\n')
}
