import type { TelegramLanguage } from '@aera/db'
import {
  lastSuccess,
  type AiRequestUsage,
  type Connection,
  type MetricResult,
  type TrustClass,
} from '@aera/domain'
import type { MetricKey } from '@aera/metrics'
import { selectHomeKpis, type WorkspaceAnalysis } from '@aera/semantic-layer'

type Insight = WorkspaceAnalysis['insights'][number]

/**
 * Telegram texts in Russian and English, built from the semantic layer. Every number here comes
 * from the deterministic analysis; nothing is estimated or invented. Output is Telegram HTML.
 * Every function takes the account language last and defaults to Russian.
 */

export type Lang = TelegramLanguage

/** Telegram interface languages answered in Russian; everything else gets English. */
const RUSSIAN_SPEAKING = new Set(['ru', 'uk', 'be', 'kk'])

/** Maps Telegram's `language_code` (an IETF tag such as `ru` or `en-US`) to a bot language. */
export function languageFromCode(code: string | null | undefined): Lang {
  const base = (code ?? '').toLowerCase().split(/[-_]/, 1)[0] ?? ''
  return RUSSIAN_SPEAKING.has(base) ? 'ru' : 'en'
}

export const isLang = (value: unknown): value is Lang => value === 'ru' || value === 'en'

const pick = <T>(lang: Lang, ru: T, en: T): T => (lang === 'en' ? en : ru)

export const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')

export const METRIC_LABELS: Partial<Record<MetricKey, string>> = {
  sessions: 'Визиты на сайт',
  new_intents: 'Новые обращения',
  leads: 'Заявки',
  qualified_leads: 'Целевые заявки',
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
  lead_to_committed_rate: 'Доля заявок, дошедших до сделки',
  committed_to_completed_rate: 'Доля сделок, доведённых до конца',
  lead_to_completed_rate: 'Конверсия обращений',
  cancellation_rate: 'Доля отмен',
  outcome_attribution_coverage: 'Доля сделок с известным источником',
  revenue_attribution_coverage: 'Доля выручки с известным источником',
  ad_spend: 'Расход на рекламу',
  cost_per_lead: 'Стоимость обращения',
  cac: 'Стоимость привлечения клиента',
  romi: 'ROMI',
  weighted_pipeline_revenue: 'Взвешенный пайплайн',
  projected_month_revenue: 'Прогноз месяца',
}

const METRIC_LABELS_EN: Partial<Record<MetricKey, string>> = {
  sessions: 'Website visits',
  new_intents: 'New requests',
  leads: 'Leads',
  qualified_leads: 'Qualified leads',
  committed_outcomes: 'Confirmed deals',
  completed_outcomes: 'Completed deals',
  cancelled_outcomes: 'Cancellations',
  lost_outcomes: 'Lost deals',
  verified_paid_revenue: 'Paid revenue',
  refunded_revenue: 'Refunds',
  net_verified_revenue: 'Net revenue',
  expected_revenue: 'Open deals, not paid (value)',
  committed_revenue: 'Won deals, not paid (value)',
  attributed_verified_revenue: 'Revenue with a known source',
  repeat_customer_rate: 'Repeat customers',
  customers: 'Customers',
  avg_verified_revenue_per_completed: 'Average sale (paid)',
  lead_to_committed_rate: 'Leads that became deals',
  committed_to_completed_rate: 'Deals seen through to the end',
  lead_to_completed_rate: 'Lead conversion',
  cancellation_rate: 'Cancellation rate',
  outcome_attribution_coverage: 'Deals with a known source',
  revenue_attribution_coverage: 'Revenue with a known source (share)',
  ad_spend: 'Ad spend',
  cost_per_lead: 'Cost per request',
  cac: 'Customer acquisition cost',
  romi: 'ROMI',
  weighted_pipeline_revenue: 'Weighted pipeline',
  projected_month_revenue: 'Month forecast',
}

/** The metric's name for users; never the raw key. */
export const metricLabel = (key: MetricKey, lang: Lang = 'ru'): string =>
  pick(lang, METRIC_LABELS, METRIC_LABELS_EN)[key] ?? METRIC_LABELS[key] ?? key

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
  ad_spend: 'расходы из подключённых рекламных кабинетов',
  cost_per_lead: 'расход на рекламу ÷ новые обращения',
  cac: 'расход на рекламу ÷ новые оплатившие клиенты',
  romi: '(оплаченная выручка − расход на рекламу) ÷ расход; ожидаемая выручка не учитывается',
}

const HOW_EN: Partial<Record<MetricKey, string>> = {
  new_intents: 'new requests, leads and deals created in the period',
  completed_outcomes: 'deals created in the period that reached a successful stage',
  lost_outcomes: 'deals created in the period and closed as lost',
  verified_paid_revenue: 'only confirmed payments from the payment source',
  expected_revenue: 'value of open deals created in the period',
  committed_revenue: 'value of won deals with no confirmed payment',
  lead_to_completed_rate: 'completed deals ÷ new requests',
  cancellation_rate: 'cancelled deals ÷ all deals in the period',
  avg_verified_revenue_per_completed: 'paid revenue ÷ completed deals',
  customers: 'number of customers in the sources at the end of the period',
  ad_spend: 'spend from the connected ad cabinets',
  cost_per_lead: 'ad spend ÷ new requests',
  cac: 'ad spend ÷ new paying customers',
  romi: '(paid revenue − ad spend) ÷ spend; expected revenue is not counted',
}

const UNAVAILABLE: Record<NonNullable<MetricResult['unavailableReason']>, string> = {
  SOURCE_NOT_CONNECTED: 'нет подключённого источника с такими данными',
  CAPABILITY_MISSING: 'подключённые источники не передают эти данные',
  AWAITING_FIRST_SYNC: 'ждём первую загрузку данных',
  INSUFFICIENT_DATA: 'данных пока недостаточно',
  MAPPING_REQUIRED: 'нужно указать, какие этапы и поля CRM что означают',
  SPEND_SOURCE_NOT_CONNECTED: 'не подключён источник расходов',
  DIMENSION_UNAVAILABLE: 'этот срез в данных не существует',
}

const UNAVAILABLE_EN: typeof UNAVAILABLE = {
  SOURCE_NOT_CONNECTED: 'no connected source has this data',
  CAPABILITY_MISSING: 'the connected sources do not send this data',
  AWAITING_FIRST_SYNC: 'waiting for the first data load',
  INSUFFICIENT_DATA: 'not enough data yet',
  MAPPING_REQUIRED: 'the CRM stages and fields need to be set up',
  SPEND_SOURCE_NOT_CONNECTED: 'no ad spend source is connected',
  DIMENSION_UNAVAILABLE: 'this slice is not present in the data',
}

/** Why a metric is `—`, in plain words. */
export function unavailableReason(
  metric: Pick<MetricResult, 'unavailableReason'>,
  lang: Lang,
): string {
  return metric.unavailableReason
    ? pick(lang, UNAVAILABLE, UNAVAILABLE_EN)[metric.unavailableReason]
    : pick(lang, 'нет данных', 'no data')
}

const TRUST: Record<TrustClass, string> = {
  VERIFIED: 'подтверждено источником',
  OBSERVED: 'по данным источника',
  ESTIMATED: 'оценка',
  ATTRIBUTED: 'источник определён точно',
  DERIVED: 'рассчитано из других показателей',
  DEGRADED: 'данные неполные — проверьте источники',
  UNAVAILABLE: 'недоступно',
}

const TRUST_EN: typeof TRUST = {
  VERIFIED: 'confirmed by the source',
  OBSERVED: 'as reported by the source',
  ESTIMATED: 'estimate',
  ATTRIBUTED: 'source known exactly',
  DERIVED: 'calculated from other numbers',
  DEGRADED: 'data is incomplete — check the sources',
  UNAVAILABLE: 'unavailable',
}

const CONNECTION_STATUS: Record<string, string> = {
  healthy: 'в порядке',
  syncing: 'загружает данные',
  degraded: 'работает с ошибками',
  action_required: 'нужно действие',
  rate_limited: 'CRM временно ограничила запросы',
  disconnected: 'отключён',
  pending: 'ждёт первой загрузки данных',
  stale: 'данные не обновляются',
}

const CONNECTION_STATUS_EN: Record<string, string> = {
  healthy: 'working',
  syncing: 'loading data',
  degraded: 'working with errors',
  action_required: 'needs action',
  rate_limited: 'the CRM is limiting requests for now',
  disconnected: 'disconnected',
  pending: 'waiting for the first data load',
  stale: 'data is not updating',
}

/** A connection status in plain words; an unknown status is never shown raw. */
export function connectionStatusLabel(status: string, lang: Lang = 'ru'): string {
  return (
    pick(lang, CONNECTION_STATUS, CONNECTION_STATUS_EN)[status] ??
    pick(lang, 'состояние неизвестно', 'status unknown')
  )
}

/** Number format of the language: `ru-RU` or `en-US`. */
export const numberLocale = (lang: Lang) => pick(lang, 'ru-RU', 'en-US')

const number = (value: number, digits = 0, lang: Lang = 'ru') =>
  new Intl.NumberFormat(numberLocale(lang), { maximumFractionDigits: digits }).format(value)

/** Money metrics are integer minor units: the value is divided by 100 here and only here. */
export function formatValue(
  metric: Pick<MetricResult, 'value' | 'unit' | 'currency'>,
  lang: Lang = 'ru',
): string {
  if (metric.value === null) return '—'
  if (metric.unit === 'money') {
    const major = metric.value / 100
    const currency = metric.currency ?? 'RUB'
    const symbol = currency === 'RUB' ? '₽' : currency
    if (Math.abs(major) >= 1_000_000)
      return lang === 'en'
        ? `${number(major / 1_000_000, 1, lang)}M ${symbol}`
        : `${number(major / 1_000_000, 1)} млн ${symbol}`
    return `${number(major, 0, lang)} ${symbol}`
  }
  if (metric.unit === 'ratio') return `${number(metric.value * 100, 1, lang)}%`
  return number(metric.value, 1, lang)
}

/** "No change" in the given language; also used to keep a negligible change neutral. */
export const noChangeText = (lang: Lang = 'ru') => pick(lang, 'без изменений', 'no change')

/** Relative change for counts and money, percentage points for ratios. */
export function formatChange(
  current: Pick<MetricResult, 'value' | 'unit'>,
  previous: Pick<MetricResult, 'value'> | undefined,
  lang: Lang = 'ru',
): string | null {
  if (current.value === null || previous?.value === null || previous === undefined) return null
  if (current.unit === 'ratio') {
    const pp = (current.value - previous.value!) * 100
    if (Math.abs(pp) < 0.05) return noChangeText(lang)
    return `${pp > 0 ? '+' : '−'}${number(Math.abs(pp), 1, lang)} ${pick(lang, 'п.п.', 'pp')}`
  }
  if (previous.value === 0) return null
  const rel = (current.value - previous.value!) / Math.abs(previous.value!)
  if (Math.abs(rel) < 0.005) return noChangeText(lang)
  return `${rel > 0 ? '+' : '−'}${number(Math.abs(rel) * 100, 0, lang)}%`
}

/** One plain-text sentence per insight. Wording mirrors the desktop; contribution ≠ cause. */
export function insightText(insight: Insight, lang: Lang = 'ru'): string {
  const p = insight.params
  const v = (key: string) => String(p[key] ?? '')
  if (lang === 'en') return insightTextEn(insight, v)
  switch (insight.type) {
    case 'REVENUE_DROP':
      return `Оплаченная выручка снизилась на ${v('percent')}%`
    case 'LEAD_TO_OUTCOME_DROP':
      return `Конверсия обращений снизилась на ${v('percent')}%`
    case 'OUTCOME_COMPLETION_DROP':
      return `Сделок, доведённых до конца, стало меньше на ${v('percent')}%`
    case 'AVERAGE_VALUE_DROP':
      return `Средний чек снизился на ${v('percent')}%`
    case 'CANCELLATION_SPIKE':
      return `Доля отмен выросла на ${v('percent')}%`
    case 'COMPLETED_OUTCOMES_DROP':
      return `Завершённых сделок стало меньше на ${v('percent')}%`
    case 'NEW_INTENTS_DROP':
      return `Новых обращений стало меньше на ${v('percent')}%`
    case 'SOURCE_QUALITY_GAP':
      return `Заявки из канала «${v('channel')}» доходят до сделки реже среднего: ${v('rate')}% против ${v('overall')}%`
    case 'ATTRIBUTION_COVERAGE_LOW':
      return `Источник известен только для ${v('percent')}% выручки`
    case 'CONNECTION_STALE':
      return `Данные устарели: ${v('connections')}`
    case 'SCHEMA_MAPPING_BROKEN':
      return `Сбились настройки этапов или полей CRM: ${v('count')}`
    case 'UNMATCHED_PAYMENT_SPIKE':
      return `Оплаты без связанной сделки: ${v('count')}`
    case 'CROSS_SOURCE_CONFLICT_SPIKE':
      return `Данные в разных системах не совпадают: ${v('count')}`
    case 'DEAL_RISK_STALE':
      return `Открытые сделки без оплаты дольше 14 дней: ${v('count')}`
    case 'FORECAST_GAP':
      return `Прогноз месяца ниже прошлого периода на ${v('percent')}%`
    case 'PIPELINE_DROP':
      return `Взвешенный пайплайн снизился на ${v('percent')}%`
    case 'SOURCE_RECONCILIATION_GAP':
      return reconciliationGapText(insight, 'ru')
    case 'CAC_PLAN_EXCEEDED':
      return cacPlanExceededText(insight, 'ru')
  }
}

function insightTextEn(insight: Insight, v: (key: string) => string): string {
  switch (insight.type) {
    case 'REVENUE_DROP':
      return `Paid revenue fell by ${v('percent')}%`
    case 'LEAD_TO_OUTCOME_DROP':
      return `Lead conversion fell by ${v('percent')}%`
    case 'OUTCOME_COMPLETION_DROP':
      return `Deals seen through to the end fell by ${v('percent')}%`
    case 'AVERAGE_VALUE_DROP':
      return `Average sale fell by ${v('percent')}%`
    case 'CANCELLATION_SPIKE':
      return `Cancellation rate rose by ${v('percent')}%`
    case 'COMPLETED_OUTCOMES_DROP':
      return `Completed deals fell by ${v('percent')}%`
    case 'NEW_INTENTS_DROP':
      return `New requests fell by ${v('percent')}%`
    case 'SOURCE_QUALITY_GAP':
      return `Leads from “${v('channel')}” become deals less often than average: ${v('rate')}% vs ${v('overall')}%`
    case 'ATTRIBUTION_COVERAGE_LOW':
      return `The source is known for only ${v('percent')}% of revenue`
    case 'CONNECTION_STALE':
      return `Data is out of date: ${v('connections')}`
    case 'SCHEMA_MAPPING_BROKEN':
      return `CRM stage or field settings are broken: ${v('count')}`
    case 'UNMATCHED_PAYMENT_SPIKE':
      return `Payments with no linked deal: ${v('count')}`
    case 'CROSS_SOURCE_CONFLICT_SPIKE':
      return `Data in different systems does not match: ${v('count')}`
    case 'DEAL_RISK_STALE':
      return `Open deals unpaid for more than 14 days: ${v('count')}`
    case 'FORECAST_GAP':
      return `Month forecast is ${v('percent')}% below the previous period`
    case 'PIPELINE_DROP':
      return `Weighted pipeline fell by ${v('percent')}%`
    case 'SOURCE_RECONCILIATION_GAP':
      return reconciliationGapText(insight, 'en')
    case 'CAC_PLAN_EXCEEDED':
      return cacPlanExceededText(insight, 'en')
  }
}

const RECONCILIATION_MEASURE_TEXT: Record<string, [string, string]> = {
  leads: ['заявки', 'leads'],
  deals: ['сделки', 'deals'],
  completed: ['завершённые сделки', 'completed deals'],
  expected_revenue: ['ожидаемая выручка', 'expected revenue'],
  verified_revenue: ['подтверждённые оплаты', 'confirmed payments'],
}
const RECONCILIATION_GROUP_TEXT: Record<string, [string, string]> = {
  advertising: ['реклама', 'advertising'],
  crm: ['CRM', 'CRM'],
  accounting: ['учётная система', 'accounting'],
}

/** What differs, between which sources, the values, the gap, the period and the data age. */
function reconciliationGapText(insight: Insight, lang: Lang): string {
  const p = insight.params
  const word = (table: Record<string, [string, string]>, key: string) => {
    const entry = table[String(p[key])]
    return entry ? pick(lang, entry[0], entry[1]) : String(p[key])
  }
  const amount = (key: string) => {
    const raw = Number(p[key] ?? 0)
    if (p['unit'] !== 'money') return number(raw, 0, lang)
    return new Intl.NumberFormat(lang === 'en' ? 'en-GB' : 'ru-RU', {
      style: 'currency',
      currency: String(p['currency']),
      maximumFractionDigits: 0,
    }).format(raw / 100)
  }
  const date = (key: string) => {
    const [y, m, d] = String(p[key]).split('-')
    return lang === 'en' ? `${d}/${m}/${y}` : `${d}.${m}.${y}`
  }
  const hours = Number(p['freshnessHours'] ?? -1)
  const fresh =
    hours < 0
      ? ''
      : pick(lang, ` Данные обновлены ${hours} ч назад.`, ` Data updated ${hours} h ago.`)
  const incomplete =
    p['incomplete'] === 1 ? pick(lang, ' Часть данных неполная.', ' Some data is incomplete.') : ''
  return pick(
    lang,
    `Источники расходятся за ${date('periodFrom')}–${date('periodTo')}: ${word(RECONCILIATION_MEASURE_TEXT, 'measure')} — ${word(RECONCILIATION_GROUP_TEXT, 'from')} ${amount('fromValue')}, ${word(RECONCILIATION_GROUP_TEXT, 'to')} ${amount('toValue')} (${p['percent']}%, порог ${p['threshold']}%). Источники: ${p['sources']}.${fresh}${incomplete}`,
    `Sources disagree for ${date('periodFrom')}–${date('periodTo')}: ${word(RECONCILIATION_MEASURE_TEXT, 'measure')} — ${word(RECONCILIATION_GROUP_TEXT, 'from')} ${amount('fromValue')}, ${word(RECONCILIATION_GROUP_TEXT, 'to')} ${amount('toValue')} (${p['percent']}%, threshold ${p['threshold']}%). Sources: ${p['sources']}.${fresh}${incomplete}`,
  )
}

function cacPlanExceededText(insight: Insight, lang: Lang): string {
  const p = insight.params
  const date = (key: string) => {
    const [y, m, d] = String(p[key] ?? '').split('-')
    return lang === 'en' ? `${d}/${m}/${y}` : `${d}.${m}.${y}`
  }
  const money = (key: 'actualMinor' | 'targetMinor') =>
    new Intl.NumberFormat(lang === 'en' ? 'en-GB' : 'ru-RU', {
      style: 'currency',
      currency: String(p['currency']),
      maximumFractionDigits: 0,
    }).format(Number(p[key] ?? 0) / 100)
  const exceededCount = Number(p['exceededCount'] ?? 1)
  const countNote =
    exceededCount > 1
      ? pick(
          lang,
          ` Каналов выше плана: ${exceededCount}.`,
          ` Channels over plan: ${exceededCount}.`,
        )
      : ''
  return (
    pick(
      lang,
      `Стоимость привлечения клиента в канале «${String(p['channel'] ?? '')}» выше плана за ${date('periodFrom')}–${date('periodTo')}: ${money('actualMinor')} при плане ${money('targetMinor')} (+${p['percent']}%, порог ${p['threshold']}%).`,
      `Customer acquisition cost for “${String(p['channel'] ?? '')}” is above plan for ${date('periodFrom')}–${date('periodTo')}: ${money('actualMinor')} vs ${money('targetMinor')} planned (+${p['percent']}%, threshold ${p['threshold']}%).`,
    ) + countNote
  )
}

/** HTML-safe variant for Telegram messages. */
export const describeInsight = (insight: Insight, lang: Lang = 'ru') =>
  escapeHtml(insightText(insight, lang))

/** Insight types about the business itself; data and integration problems are reported apart. */
export const BUSINESS_SIGNALS: ReadonlySet<Insight['type']> = new Set([
  'REVENUE_DROP',
  'LEAD_TO_OUTCOME_DROP',
  'OUTCOME_COMPLETION_DROP',
  'AVERAGE_VALUE_DROP',
  'CANCELLATION_SPIKE',
  'COMPLETED_OUTCOMES_DROP',
  'NEW_INTENTS_DROP',
  'SOURCE_QUALITY_GAP',
  'DEAL_RISK_STALE',
  'FORECAST_GAP',
  'PIPELINE_DROP',
  'SOURCE_RECONCILIATION_GAP',
  'CAC_PLAN_EXCEEDED',
])

/**
 * Alert dedupe key. Rolling-window signals are reported once per local day; mature-period
 * reconciliation and CAC-plan signals are reported once for their stable period-scoped id.
 */
export const signalAlertKey = (insight: Insight, localDate: string) =>
  insight.type === 'SOURCE_RECONCILIATION_GAP' || insight.type === 'CAC_PLAN_EXCEEDED'
    ? `signal:${insight.id}`
    : `signal:${insight.type}:${localDate}`

export const isBusinessSignal = (insight: Insight) => BUSINESS_SIGNALS.has(insight.type)

const SEVERITY_ICON: Record<Insight['severity'], string> = {
  critical: '🔴',
  warning: '🟠',
  info: '🔵',
}

export const SEVERITY_LABEL: Record<Insight['severity'], string> = {
  critical: 'Критично',
  warning: 'Внимание',
  info: 'К сведению',
}

const SEVERITY_LABEL_EN: typeof SEVERITY_LABEL = {
  critical: 'Critical',
  warning: 'Attention',
  info: 'For your information',
}

export const severityLabel = (severity: Insight['severity'], lang: Lang = 'ru') =>
  pick(lang, SEVERITY_LABEL, SEVERITY_LABEL_EN)[severity]

const rank = (insight: Insight) =>
  (insight.severity === 'critical' ? 2 : insight.severity === 'warning' ? 1 : 0) * 10 +
  Math.min(9, Math.abs(insight.magnitude ?? 0) * 10)

export function topInsights(insights: readonly Insight[], limit = 3): Insight[] {
  return [...insights].sort((a, b) => rank(b) - rank(a)).slice(0, limit)
}

export function insightLines(insights: readonly Insight[], lang: Lang = 'ru'): string[] {
  return insights.map((insight) => {
    const degraded =
      insight.trust === 'DEGRADED'
        ? pick(lang, ' <i>— данные неполные</i>', ' <i>— data is incomplete</i>')
        : ''
    return `${SEVERITY_ICON[insight.severity]} ${describeInsight(insight, lang)}${degraded}`
  })
}

export function metricLine(
  key: MetricKey,
  analysis: Pick<WorkspaceAnalysis, 'current' | 'comparison'>,
  lang: Lang = 'ru',
): string {
  const metric = analysis.current.metrics[key]
  const label = escapeHtml(metricLabel(key, lang))
  if (metric.value === null)
    return `${label}: — <i>${escapeHtml(unavailableReason(metric, lang))}</i>`
  const change = formatChange(metric, analysis.comparison.metrics[key], lang)
  return `${label}: <b>${escapeHtml(formatValue(metric, lang))}</b>${change ? `  ${escapeHtml(change)}` : ''}`
}

/** Plain-text list of what makes the numbers less reliable right now. */
export function dataProblems(
  connections: readonly Connection[],
  insights: readonly Insight[] = [],
  openIssues = 0,
  lang: Lang = 'ru',
): string[] {
  const active = connections.filter((c) => c.health.status !== 'disconnected')
  const brokenConnections = active.filter((c) =>
    ['degraded', 'action_required', 'rate_limited'].includes(c.health.status),
  )
  const brokenNames = new Set(brokenConnections.map((c) => c.displayName))
  // A stale-data insight about a connection already listed as broken repeats the same problem.
  const covered = (insight: Insight) =>
    insight.type === 'CONNECTION_STALE' &&
    String(insight.params['connections'] ?? '')
      .split(', ')
      .every((name) => brokenNames.has(name))
  return [
    ...brokenConnections.map(
      (c) => `${c.displayName} — ${connectionStatusLabel(c.health.status, lang)}`,
    ),
    ...insights.filter((i) => !isBusinessSignal(i) && !covered(i)).map((i) => insightText(i, lang)),
    ...(openIssues > 0
      ? [`${pick(lang, 'Серьёзных ошибок в данных', 'Serious data errors')}: ${openIssues}`]
      : []),
  ]
}

export function dataState(
  connections: readonly Connection[],
  insights: readonly Insight[] = [],
  openIssues = 0,
  lang: Lang = 'ru',
): { ok: boolean; title: string; items: string[]; text: string } {
  if (!connections.some((c) => c.health.status !== 'disconnected'))
    return lang === 'en'
      ? {
          ok: false,
          title: 'CRM and other systems are not connected yet',
          items: [],
          text: 'CRM and other systems are not connected yet.',
        }
      : {
          ok: false,
          title: 'CRM и другие системы пока не подключены',
          items: [],
          text: 'CRM и другие системы пока не подключены.',
        }
  const items = dataProblems(connections, insights, openIssues, lang)
  if (lang === 'en')
    return items.length === 0
      ? { ok: true, title: 'Data is fine', items, text: 'Data: all fine, connections are working.' }
      : {
          ok: false,
          title: 'Data needs attention',
          items,
          text: `Data needs attention: ${items.join('; ')}. Affected numbers may be incomplete.`,
        }
  return items.length === 0
    ? {
        ok: true,
        title: 'Данные в порядке',
        items,
        text: 'Данные: всё в порядке, подключения работают.',
      }
    : {
        ok: false,
        title: 'Данные требуют внимания',
        items,
        text: `Данные требуют внимания: ${items.join('; ')}. Затронутые показатели могут быть неполными.`,
      }
}

/** Short data line for chat messages; the full list lives in the app. */
export function dataStateLine(
  connections: readonly Connection[],
  insights: readonly Insight[] = [],
  lang: Lang = 'ru',
): string {
  const state = dataState(connections, insights, 0, lang)
  if (state.ok || state.items.length === 0) return `<i>${escapeHtml(state.text)}</i>`
  const rest = state.items.length - 1
  if (lang === 'en')
    return `<i>Data needs attention: ${escapeHtml(state.items[0]!)}${
      rest > 0 ? ` and ${rest} more` : ''
    }. Numbers may be incomplete, details in AERA.</i>`
  return `<i>Данные требуют внимания: ${escapeHtml(state.items[0]!)}${
    rest > 0 ? ` и ещё ${rest}` : ''
  }. Цифры могут быть неполными, подробности в AERA.</i>`
}

// ---------------------------------------------------------------------------------------------
// Mini App presentation: the app renders these strings as they are, so wording and number
// formatting have one owner (this module) for the chat and the app.
// ---------------------------------------------------------------------------------------------

/** Metrics where a smaller value is the better outcome. */
const LOWER_IS_BETTER: ReadonlySet<MetricKey> = new Set([
  'cancellation_rate',
  'cancelled_outcomes',
  'lost_outcomes',
  'refunded_revenue',
  'cost_per_lead',
  'cac',
])

export type PresentedMetric = {
  key: MetricKey
  label: string
  formatted: string
  changeText: string | null
  tone: 'positive' | 'negative' | 'neutral'
  note: string | null
}

export function presentMetric(
  key: MetricKey,
  analysis: Pick<WorkspaceAnalysis, 'current' | 'comparison'>,
  lang: Lang = 'ru',
): PresentedMetric {
  const metric = analysis.current.metrics[key]
  const previous = analysis.comparison.metrics[key]
  const changeText = formatChange(metric, previous, lang)
  let tone: PresentedMetric['tone'] = 'neutral'
  if (
    changeText !== null &&
    changeText !== noChangeText(lang) &&
    metric.value !== null &&
    previous?.value != null
  ) {
    const up = metric.value > previous.value
    tone = up !== LOWER_IS_BETTER.has(key) ? 'positive' : 'negative'
  }
  return {
    key,
    label: metricLabel(key, lang),
    formatted: formatValue(metric, lang),
    changeText,
    tone,
    note:
      metric.value === null
        ? unavailableReason(metric, lang)
        : metric.trust === 'DEGRADED'
          ? pick(lang, 'данные неполные', 'data is incomplete')
          : null,
  }
}

export type PresentedInsight = {
  id: string
  kind: 'business' | 'data'
  severity: Insight['severity']
  severityLabel: string
  text: string
  detail: string | null
}

export function presentInsight(
  insight: Insight,
  currency: string,
  lang: Lang = 'ru',
): PresentedInsight {
  const evidence = insight.evidence.find((e) => e.unit !== 'text' && e.current !== null)
  const fmt = (value: number | null) =>
    evidence && value !== null
      ? formatValue({ value, unit: evidence.unit as MetricResult['unit'], currency }, lang)
      : null
  const now = evidence ? fmt(evidence.current) : null
  const before = evidence ? fmt(evidence.comparison) : null
  return {
    id: insight.id,
    kind: isBusinessSignal(insight) ? 'business' : 'data',
    severity: insight.severity,
    severityLabel: severityLabel(insight.severity, lang),
    text: insightText(insight, lang),
    detail: now
      ? lang === 'en'
        ? before
          ? `Now ${now}, was ${before}`
          : `Now ${now}`
        : before
          ? `Сейчас ${now}, было ${before}`
          : `Сейчас ${now}`
      : null,
  }
}

/**
 * One line about advertising when a spend source delivers spend: spend and cost per request,
 * each with its change. Nothing at all when spend is unknown (no ad cabinet connected).
 */
export function adSpendLine(
  analysis: Pick<WorkspaceAnalysis, 'current' | 'comparison'>,
  lang: Lang = 'ru',
): string | null {
  const spend = analysis.current.metrics.ad_spend
  if (spend.value === null) return null
  const part = (key: 'ad_spend' | 'cost_per_lead', label: string) => {
    const metric = analysis.current.metrics[key]
    const change = formatChange(metric, analysis.comparison.metrics[key], lang)
    return `${label} <b>${escapeHtml(formatValue(metric, lang))}</b>${change ? ` (${escapeHtml(change)})` : ''}`
  }
  return [
    `${pick(lang, 'Реклама', 'Ads')}: ${part('ad_spend', pick(lang, 'расход', 'spend'))}`,
    part('cost_per_lead', pick(lang, 'обращение', 'per request')),
  ].join(' · ')
}

/** Ad metrics added to the Mini App numbers when spend is known; none otherwise. */
export function adKpis(analysis: Pick<WorkspaceAnalysis, 'current'>): MetricKey[] {
  return analysis.current.metrics.ad_spend.value === null ? [] : ['ad_spend', 'cost_per_lead']
}

export type DigestOptions = {
  kpis: readonly MetricKey[]
  periodLabel: string
  /** Extra number lines (e.g. the deal cycle), already HTML-safe; empty ones are skipped. */
  extraLines?: readonly (string | null)[]
}

/**
 * The daily digest: what changed first, then the key numbers with their change, then whether
 * the data behind them can be trusted.
 */
export function composeDigest(
  analysis: WorkspaceAnalysis,
  options: DigestOptions,
  lang: Lang = 'ru',
): string {
  const top = topInsights(analysis.insights.filter(isBusinessSignal))
  const parts = [
    `<b>${pick(lang, 'Сводка', 'Summary')} · ${escapeHtml(analysis.workspace.name)}</b>`,
    `<i>${escapeHtml(options.periodLabel)}</i>`,
    '',
    pick(lang, '<b>Главное</b>', '<b>Key changes</b>'),
    ...(top.length
      ? insightLines(top, lang)
      : [pick(lang, 'Значимых изменений нет.', 'No significant changes.')]),
    '',
    pick(lang, '<b>Показатели</b>', '<b>Numbers</b>'),
    ...options.kpis.map((key) => metricLine(key, analysis, lang)),
    ...[adSpendLine(analysis, lang), ...(options.extraLines ?? [])].filter(
      (line): line is string => line !== null,
    ),
    '',
    dataStateLine(analysis.connections, analysis.insights, lang),
    '',
    pick(
      lang,
      '<i>Можно спросить обычным сообщением, например: «что с конверсией за месяц?»</i>',
      '<i>You can ask in a plain message, for example: “how is conversion this month?”</i>',
    ),
  ]
  return parts.join('\n')
}

/** `kpis` is the linked user's resolved preference; without it the automatic selection is used. */
export function composeSummary(
  analysis: WorkspaceAnalysis,
  days: number,
  lang: Lang = 'ru',
  kpis: readonly MetricKey[] = selectHomeKpis(analysis.connections),
): string {
  return [
    `<b>${escapeHtml(analysis.workspace.name)} · ${escapeHtml(periodLabel(days, lang))}</b>`,
    '',
    ...kpis.map((key) => metricLine(key, analysis, lang)),
    '',
    dataStateLine(analysis.connections, analysis.insights, lang),
  ].join('\n')
}

export function composeInsightList(analysis: WorkspaceAnalysis, lang: Lang = 'ru'): string {
  const top = topInsights(analysis.insights.filter(isBusinessSignal), 5)
  return [
    pick(lang, '<b>Что изменилось</b>', '<b>What changed</b>'),
    '',
    ...(top.length
      ? insightLines(top, lang)
      : [
          pick(lang, 'Значимых изменений за период нет.', 'No significant changes in this period.'),
        ]),
    '',
    dataStateLine(analysis.connections, analysis.insights, lang),
  ].join('\n')
}

/** A generated generic webhook is not proof that a named external system is connected.
 * Only an authenticated, accepted delivery proves activity on the endpoint. */
function evidenceBasedSourceStatus(connection: Connection, lang: Lang): string {
  if (connection.providerKey !== 'generic-webhook')
    return connectionStatusLabel(connection.health.status, lang)
  if (
    ['degraded', 'rate_limited'].includes(connection.health.status) ||
    (connection.health.status === 'action_required' && connection.health.lastWebhookAt)
  )
    return connectionStatusLabel(connection.health.status, lang)
  return connection.health.lastWebhookAt
    ? pick(
        lang,
        'вебхук получает события; система-отправитель не подтверждена',
        'webhook receives events; sending system not verified',
      )
    : pick(
        lang,
        'вебхук создан; поступление событий не подтверждено',
        'webhook created; no verified event delivery',
      )
}

export function composeSources(connections: readonly Connection[], lang: Lang = 'ru'): string {
  const active = connections.filter((c) => c.health.status !== 'disconnected')
  const lines = active.map(
    (c) => `${escapeHtml(c.displayName)} — ${escapeHtml(evidenceBasedSourceStatus(c, lang))}`,
  )
  return [
    pick(lang, '<b>Подключённые системы</b>', '<b>Connected systems</b>'),
    '',
    ...(lines.length
      ? lines
      : [
          pick(
            lang,
            'CRM и другие системы пока не подключены.',
            'CRM and other systems are not connected yet.',
          ),
        ]),
  ].join('\n')
}

export function composeSignalAlert(
  workspaceName: string,
  insights: readonly Insight[],
  lang: Lang = 'ru',
): string {
  return [
    `<b>${pick(lang, 'AERA заметила изменения', 'AERA noticed changes')} · ${escapeHtml(workspaceName)}</b>`,
    '',
    ...insightLines(insights, lang),
    '',
    pick(
      lang,
      '<i>Это то, что видно по данным, а не доказанная причина. Подробности в AERA.</i>',
      '<i>This is what the data shows, not a proven cause. Details in AERA.</i>',
    ),
  ].join('\n')
}

/** One affected source in a data-problem alert. `lastUpdateAt` is null when it never brought data. */
export type DataProblemSource = { name: string; status: string; lastUpdateAt: string | null }

/** «1 дек., 09:15» in the workspace time zone; unknown stays «—», never a made-up time. */
export function sourceUpdateTime(iso: string | null, timeZone: string, lang: Lang = 'ru'): string {
  const time = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(time)) return '—'
  return new Intl.DateTimeFormat(numberLocale(lang), {
    timeZone,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(time))
}

/**
 * The sources behind a data-problem alert, one per connection: a broken connection keeps its
 * own status, a source with a stale-data issue reads «данные не обновляются».
 */
export function dataProblemSources(
  connections: readonly Connection[],
  issues: readonly { connectionId?: string | null; section: string }[],
  broken: readonly Connection[],
): DataProblemSource[] {
  const byId = new Map(connections.map((connection) => [connection.id, connection]))
  const out = new Map<string, DataProblemSource>()
  for (const connection of broken)
    out.set(connection.id, {
      name: connection.displayName || connection.id,
      status: connection.health.status,
      lastUpdateAt: lastSuccess(connection.health),
    })
  for (const issue of issues) {
    const connection = issue.connectionId ? byId.get(issue.connectionId) : undefined
    if (!connection || out.has(connection.id)) continue
    out.set(connection.id, {
      name: connection.displayName || connection.id,
      status: issue.section === 'freshness' ? 'stale' : connection.health.status,
      lastUpdateAt: lastSuccess(connection.health),
    })
  }
  return [...out.values()]
}

/**
 * Alert about broken data: how many serious errors and broken connections there are and, for
 * each affected source, its name, state and when it last brought data, so the owner knows what
 * to open without visiting AERA first.
 */
export function composeDataProblemAlert(
  workspaceName: string,
  issueCount: number,
  brokenCount: number,
  lang: Lang = 'ru',
  sources: readonly DataProblemSource[] = [],
  timeZone = 'Europe/Moscow',
): string {
  const lines = sources
    .slice(0, 5)
    .map(
      (source) =>
        `• ${escapeHtml(source.name)} — ${escapeHtml(connectionStatusLabel(source.status, lang))}, ${pick(lang, 'последнее обновление', 'last update')} ${escapeHtml(sourceUpdateTime(source.lastUpdateAt, timeZone, lang))}`,
    )
  const more =
    sources.length > 5
      ? [pick(lang, `…и ещё ${sources.length - 5}`, `…and ${sources.length - 5} more`)]
      : []
  const detail = lines.length ? ['', ...lines, ...more] : []
  if (lang === 'en')
    return [
      `<b>⚠️ Data problem · ${escapeHtml(workspaceName)}</b>`,
      '',
      `Serious data errors: <b>${issueCount}</b>`,
      `Connections with errors: <b>${brokenCount}</b>`,
      ...detail,
      '',
      'Until this is fixed, some numbers may be incomplete.',
    ].join('\n')
  return [
    `<b>⚠️ Проблема с данными · ${escapeHtml(workspaceName)}</b>`,
    '',
    `Серьёзных ошибок в данных: <b>${issueCount}</b>`,
    `Подключений с ошибками: <b>${brokenCount}</b>`,
    ...detail,
    '',
    'Пока это не исправлено, часть цифр может быть неполной.',
  ].join('\n')
}

// ---------------------------------------------------------------------------------------------
// Questions. The interpreter only chooses a metric and a period; numbers always come from the
// semantic layer. An AI interpreter can replace `interpretQuestion` behind the same type later.
// ---------------------------------------------------------------------------------------------

export type QuestionIntent =
  | { kind: 'metric'; metric: MetricKey | 'revenue'; days: number }
  | { kind: 'changes'; days: number }
  | { kind: 'investigation'; days: number }
  | { kind: 'sources' }

const DAY_MS = 86_400_000

/**
 * The single place the bot turns "N days" into periods. A request longer than the workspace
 * history is shortened, and callers must label the answer with the returned `days`.
 */
export function windowFor(now: Date, requestedDays: number, historyDays: number) {
  const days = Math.max(1, Math.min(requestedDays, historyDays))
  const to = now.getTime()
  const from = to - days * DAY_MS
  return {
    days,
    period: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    comparison: {
      from: new Date(from - days * DAY_MS).toISOString(),
      to: new Date(from).toISOString(),
    },
  }
}

function plural(n: number, one: string, few: string, many: string) {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few
  return many
}

/** "За 7 дней в сравнении с предыдущими 7 днями". */
export function comparisonLabel(days: number, lang: Lang = 'ru'): string {
  if (lang === 'en')
    return days === 1
      ? 'Last 24 hours compared with the previous 24 hours'
      : `Last ${days} days compared with the previous ${days} days`
  if (days === 1) return 'За последние сутки в сравнении с предыдущими сутками'
  return `За ${days} ${plural(days, 'день', 'дня', 'дней')} в сравнении с предыдущими ${days} ${plural(days, 'днём', 'днями', 'днями')}`
}

export function periodLabel(days: number, lang: Lang = 'ru'): string {
  if (lang === 'en') return days === 1 ? 'in the last 24 hours' : `in the last ${days} days`
  if (days === 1) return 'за последние сутки'
  return `за ${days} ${plural(days, 'день', 'дня', 'дней')}`
}

/** "Доступная история — 30 дней." when the history is shorter than the question asked. */
function historyNote(days: number, lang: Lang): string {
  if (lang === 'en') return `Available history: ${days === 1 ? '24 hours' : `${days} days`}.`
  return `Доступная история — ${periodLabel(days).slice(3)}.`
}

/** Matches at the start of a word: JavaScript's \b does not understand Cyrillic. */
const at = (stem: string) => new RegExp(`(?<![а-яa-z])(?:${stem})`)

/**
 * Russian stems first, then English words, in one pattern per topic. The order of topics is the
 * priority: "what changed" wins over a metric, revenue wins over deals ("sales revenue").
 */
const TOPICS: Array<[RegExp, MetricKey | 'changes' | 'sources' | 'revenue']> = [
  [
    at(
      'что\\s+(?:изменил|случил|происход)|почему|главн|сигнал|инсайт' +
        "|what\\s+(?:has\\s+|have\\s+)?(?:changed|happened)|what'?s\\s+(?:new|changed|happening)|why(?![a-z])|changes(?![a-z])|signals?(?![a-z])|insights?(?![a-z])",
    ),
    'changes',
  ],
  [at('конверси|conversion|convert'), 'lead_to_completed_rate'],
  [at('отмен|cancel'), 'cancellation_rate'],
  [at('проигр|отказ|слил|lost(?![a-z])|los(?:e|ing)(?![a-z])'), 'lost_outcomes'],
  [
    at(
      'средн[а-я]*\\s+чек|чек(?![а-я])|average\\s+(?:check|sale|order|deal|ticket|purchase)|avg\\s+(?:check|sale|order|deal)|aov(?![a-z])',
    ),
    'avg_verified_revenue_per_completed',
  ],
  [
    at(
      'в\\s+работе|воронк|пайплайн|открыт[а-я]*\\s+сдел|pipeline|funnel|in\\s+progress|open\\s+deals?(?![a-z])',
    ),
    'expected_revenue',
  ],
  [
    at(
      'выручк|оборот|денег|деньги|оплат|revenue|income|money|turnover|earn|paid(?![a-z])|payments?(?![a-z])',
    ),
    'revenue',
  ],
  [
    at('сдел(?:к|ок)|продаж|выигр|deals?(?![a-z])|sales?(?![a-z])|sold|won(?![a-z])'),
    'completed_outcomes',
  ],
  [
    at('заяв|обращени|лид|leads?(?![a-z])|requests?(?![a-z])|inquir|enquir|applications?(?![a-z])'),
    'new_intents',
  ],
  [at('клиент|customers?(?![a-z])|clients?(?![a-z])|buyers?(?![a-z])'), 'customers'],
  [
    at(
      'источник|интеграц|синхрониз|подключени|обновля|sources?(?![a-z])|integrations?(?![a-z])|sync|connect',
    ),
    'sources',
  ],
]

const WORD_NUMBERS: Record<string, number> = {
  две: 2,
  два: 2,
  три: 3,
  четыре: 4,
  пять: 5,
  шесть: 6,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
}

/** Days a question asks about (7 when it names no period). Also used by the Ask agent router. */
export function periodOf(text: string): number {
  const number =
    '(\\d{1,3}|две|два|три|четыре|пять|шесть|(?<![a-z])(?:one|two|three|four|five|six))'
  const count = (m: RegExpMatchArray) => WORD_NUMBERS[m[1]!] ?? Number(m[1])
  const days = text.match(new RegExp(`(?<![\\d])${number}\\s*(?:дн|день|дня|сут|-?days?(?![a-z]))`))
  if (days) return count(days)
  const weeks = text.match(new RegExp(`(?<![\\d])${number}\\s*(?:недел|-?weeks?(?![a-z]))`))
  if (weeks) return count(weeks) * 7
  const months = text.match(new RegExp(`(?<![\\d])${number}\\s*(?:месяц|-?months?(?![a-z]))`))
  if (months) return count(months) * 30
  if (at('полгода|пол\\s+года|half\\s+(?:a\\s+)?year').test(text)) return 182
  if (at('сегодня|вчера|сутк|today|yesterday|24\\s*hours').test(text)) return 1
  if (at('квартал|quarter').test(text)) return 90
  if (at('месяц|month').test(text)) return 30
  if (at('год(?![а-я])|года(?![а-я])|за\\s+год|year').test(text)) return 365
  return 7
}

const WHY = at('почему|отчего|из-за\\s+чего|в\\s+чем\\s+причин|why(?![a-z])|what\\s+caused')
const REVENUE_WORDS = at('выручк|оборот|продаж|оплат|revenue|sales?(?![a-z])|income|turnover')

export function interpretQuestion(input: string): QuestionIntent | null {
  const text = input.toLowerCase().replaceAll('ё', 'е').replaceAll('’', "'")
  const topic = TOPICS.find(([pattern]) => pattern.test(text))?.[1]
  if (!topic) return null
  if (topic === 'sources') return { kind: 'sources' }
  const days = Math.min(365, Math.max(1, periodOf(text)))
  // «Почему упала выручка?»: a why-question about revenue gets the drilldown, not the digest.
  if (WHY.test(text) && REVENUE_WORDS.test(text)) return { kind: 'investigation', days }
  if (topic === 'changes') return { kind: 'changes', days }
  return { kind: 'metric', metric: topic, days }
}

export const QUESTION_HELP = [
  'Пока я понимаю вопросы о выручке, сделках, конверсии, отменах, проигранных сделках, заявках, клиентах, подключённых системах и о том, что изменилось.',
  '',
  'Например: «сколько сделок за месяц», «что с конверсией за 2 недели», «что изменилось за неделю».',
].join('\n')

export const QUESTION_HELP_EN = [
  'For now I understand questions about revenue, deals, conversion, cancellations, lost deals, leads, customers, connected systems and what changed.',
  '',
  'For example: “how many deals this month”, “conversion for 2 weeks”, “what changed this week”.',
].join('\n')

export const questionHelp = (lang: Lang = 'ru') => pick(lang, QUESTION_HELP, QUESTION_HELP_EN)

/** Reply instead of business data while the workspace is frozen after its trial. */
export function workspaceFrozen(lang: Lang = 'ru'): string {
  return pick(
    lang,
    [
      '<b>Пробный период закончился</b>',
      '',
      'Данные и синхронизация с CRM приостановлены. Выберите тариф в кабинете AERA: Аккаунт → Тариф и оплата — и всё продолжит работать с того же места.',
    ].join('\n'),
    [
      '<b>Your trial has ended</b>',
      '',
      'Data and CRM sync are paused. Choose a plan in your AERA account: Account → Plan and payment — and everything continues where it stopped.',
    ].join('\n'),
  )
}

/** Reply when the workspace has spent its AI requests for the current period. */
export function aiLimitReached(usage: AiRequestUsage, lang: Lang = 'ru'): string {
  const locale = lang === 'en' ? 'en-US' : 'ru-RU'
  const count = (value: number) => value.toLocaleString(locale)
  const renews = new Date(usage.periodEnd).toLocaleDateString(locale, {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  })
  return pick(
    lang,
    [
      '<b>Запросы к ИИ на этот период закончились</b>',
      '',
      `Использовано ${count(usage.used)} из ${count(usage.limit)}. Лимит обновится ${renews}.`,
      'Добавить +500 запросов за 349 ₽ в месяц можно в кабинете AERA: Аккаунт → Тариф и оплата.',
    ].join('\n'),
    [
      '<b>AI requests for this period are used up</b>',
      '',
      `Used ${count(usage.used)} of ${count(usage.limit)}. The limit renews on ${renews}.`,
      'You can add +500 requests for 349 ₽ a month in the AERA account: Account → Plan and payment.',
    ].join('\n'),
  )
}

function valueLine(analysis: WorkspaceAnalysis, key: MetricKey, lang: Lang): string {
  const metric = analysis.current.metrics[key]
  const previous = analysis.comparison.metrics[key]
  const change = formatChange(metric, previous, lang)
  return `<b>${escapeHtml(formatValue(metric, lang))}</b>${
    previous && previous.value !== null
      ? ` — ${pick(lang, 'было', 'was')} ${escapeHtml(formatValue(previous, lang))}${change ? ` (${escapeHtml(change)})` : ''}`
      : ''
  }`
}

/**
 * Answers with the number, its change, how it is calculated and how far it can be trusted.
 * `days` is the window actually analysed, which may be shorter than the one asked for.
 */
export function answerMetric(
  analysis: WorkspaceAnalysis,
  intent: Extract<QuestionIntent, { kind: 'metric' }>,
  days: number,
  lang: Lang = 'ru',
): string {
  // "Revenue" always means paid revenue. CRM deal value is shown separately and labelled,
  // never substituted for it.
  const key: MetricKey = intent.metric === 'revenue' ? 'verified_paid_revenue' : intent.metric
  const metric = analysis.current.metrics[key]
  const lines = [
    `<b>${escapeHtml(metricLabel(key, lang))} ${escapeHtml(periodLabel(days, lang))}</b>`,
  ]
  if (days < intent.days) lines.push(`<i>${escapeHtml(historyNote(days, lang))}</i>`)
  if (metric.value === null) {
    const reason = unavailableReason(metric, lang)
    lines.push('', `${pick(lang, 'Не могу ответить', "Can't answer")}: ${escapeHtml(reason)}.`)
  } else {
    const how =
      pick(lang, HOW, HOW_EN)[key] ??
      pick(lang, 'по общим правилам расчёта AERA', 'by the standard AERA rules')
    lines.push(
      '',
      valueLine(analysis, key, lang),
      '',
      `${pick(lang, 'Как посчитано', 'How it is calculated')}: ${escapeHtml(how)}.`,
      `${pick(lang, 'Надёжность', 'Reliability')}: ${escapeHtml(pick(lang, TRUST, TRUST_EN)[metric.trust])}.`,
    )
  }
  const deals = analysis.current.metrics.committed_revenue
  if (intent.metric === 'revenue' && metric.value === null && deals.value !== null)
    lines.push(
      '',
      `${escapeHtml(metricLabel('committed_revenue', lang))}: ${valueLine(analysis, 'committed_revenue', lang)}`,
      pick(
        lang,
        '<i>Это сумма выигранных сделок из CRM, а не подтверждённые оплаты.</i>',
        '<i>This is the value of won deals in the CRM, not confirmed payments.</i>',
      ),
    )
  return lines.join('\n')
}

export function answerChanges(
  analysis: WorkspaceAnalysis,
  days: number,
  lang: Lang = 'ru',
): string {
  const top = topInsights(analysis.insights.filter(isBusinessSignal), 5)
  return [
    `<b>${pick(lang, 'Что изменилось', 'What changed')} ${escapeHtml(periodLabel(days, lang))}</b>`,
    '',
    ...(top.length
      ? insightLines(top, lang)
      : [pick(lang, 'Значимых изменений нет.', 'No significant changes.')]),
    '',
    dataStateLine(analysis.connections, analysis.insights, lang),
  ].join('\n')
}
