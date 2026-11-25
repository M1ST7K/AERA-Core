import type {
  AskAeraLocale,
  AskAeraSourceDto,
  AskBlockDto,
  AskBlockPeriodDto,
  AskBlockPinDto,
  AskBlockUnit,
  AskComparisonBlockDto,
  AskMetricBlockDto,
  AskTableBlockDto,
  RevenueInvestigationDto,
} from '@aera/contracts/ask-aera'
import type { MetricResult, Period } from '@aera/domain'
import type { MetricKey } from '@aera/metrics'
import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import { metricLabel, unavailableReason } from '../telegram-text'

/**
 * Typed Ask answer blocks built by Core from facts it computed itself (ADR-025). The model never
 * supplies a number here: it may only choose and order blocks. Unknown stays `null` (the cabinet
 * renders «—»); expected and paid money never share a block.
 */

const PIN_DAYS = ['1', '7', '30', '90', '365'] as const
const ANALYSIS_PIN_KEYS: ReadonlySet<string> = new Set([
  'new_intents',
  'leads',
  'completed_outcomes',
  'lost_outcomes',
  'verified_paid_revenue',
  'refunded_revenue',
  'net_verified_revenue',
  'expected_revenue',
  'committed_revenue',
  'customers',
  'avg_verified_revenue_per_completed',
  'lead_to_completed_rate',
  'cancellation_rate',
])

export function blockPeriod(period: Period, days: number | null): AskBlockPeriodDto {
  return { from: period.from, to: period.to, days }
}

/** A pin only for a metric the Home catalog lists, with a period a Home widget can keep. */
export function analysisPin(
  key: string,
  days: number | null,
  view: AskBlockPinDto['widget']['view'],
): AskBlockPinDto | undefined {
  const pinDays = PIN_DAYS.find((item) => Number(item) === days)
  if (!ANALYSIS_PIN_KEYS.has(key) || !pinDays) return undefined
  return { kind: 'metric_widget', widget: { metricId: `a.${key}`, view, days: pinDays } }
}

/** A pin for any catalog metric (`crm.*`, `a.*`), optionally split like the Home widget. */
export function catalogPin(
  metricId: string,
  days: number | null,
  view: AskBlockPinDto['widget']['view'],
  by?: NonNullable<AskBlockPinDto['widget']['by']>,
): AskBlockPinDto | undefined {
  const pinDays = PIN_DAYS.find((item) => Number(item) === days)
  if (!pinDays || !/^(?:a|crm)\.[A-Za-z0-9_]{1,80}$/.test(metricId)) return undefined
  return { kind: 'metric_widget', widget: { metricId, view, days: pinDays, ...(by ? { by } : {}) } }
}

export const delta = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? null : a - b

export const deltaPct = (a: number | null, b: number | null): number | null =>
  a === null || b === null || b === 0 ? null : (a - b) / Math.abs(b)

const unitOf = (metric: Pick<MetricResult, 'unit'>): AskBlockUnit => metric.unit

/** The number, its comparison and its trust for one semantic-layer metric. */
export function metricBlock(
  analysis: WorkspaceAnalysis,
  key: MetricKey,
  days: number,
  locale: AskAeraLocale,
): AskMetricBlockDto {
  const current = analysis.current.metrics[key]
  const previous = analysis.comparison.metrics[key]
  const pin = analysisPin(key, days, 'number')
  return {
    type: 'metric',
    metricKey: key,
    label: metricLabel(key, locale),
    value: current.value,
    unit: unitOf(current),
    currency:
      current.unit === 'money' ? (current.currency ?? analysis.workspace.baseCurrency) : null,
    ...(current.revenueType ? { revenueType: current.revenueType } : {}),
    comparison: previous?.value ?? null,
    delta: delta(current.value, previous?.value ?? null),
    trust: current.trust,
    period: blockPeriod(analysis.current.period, days),
    comparisonPeriod: blockPeriod(analysis.comparison.period, days),
    ...(current.value === null ? { unavailableReason: unavailableReason(current, locale) } : {}),
    ...(pin ? { pin } : {}),
  }
}

/** This period against the previous one for one metric, as a comparison card. */
export function comparisonBlock(
  analysis: WorkspaceAnalysis,
  key: MetricKey,
  days: number,
  locale: AskAeraLocale,
): AskComparisonBlockDto {
  const current = analysis.current.metrics[key]
  const previous = analysis.comparison.metrics[key]
  const pin = analysisPin(key, days, 'number')
  return {
    type: 'comparison',
    metricKey: key,
    label: metricLabel(key, locale),
    unit: unitOf(current),
    currency:
      current.unit === 'money' ? (current.currency ?? analysis.workspace.baseCurrency) : null,
    ...(current.revenueType ? { revenueType: current.revenueType } : {}),
    a: {
      label: locale === 'ru' ? 'Этот период' : 'This period',
      period: blockPeriod(analysis.current.period, days),
      value: current.value,
    },
    b: {
      label: locale === 'ru' ? 'Прошлый период' : 'Previous period',
      period: blockPeriod(analysis.comparison.period, days),
      value: previous?.value ?? null,
    },
    delta: delta(current.value, previous?.value ?? null),
    deltaPct: deltaPct(current.value, previous?.value ?? null),
    trust: current.trust,
    ...(pin ? { pin } : {}),
  }
}

export function caveatsBlock(
  sources: AskAeraSourceDto[],
  limitations: string[],
): AskBlockDto | null {
  const unique = [...new Set(limitations.filter((item) => item.trim()))]
  if (!unique.length && !sources.length) return null
  return { type: 'caveats', sources, limitations: unique }
}

const TRUST_NOTE: Partial<Record<MetricResult['trust'], { ru: string; en: string }>> = {
  DEGRADED: {
    ru: 'Данные неполные: часть источников отстаёт или не передаёт поля.',
    en: 'Incomplete data: some sources lag or do not send the fields.',
  },
  ESTIMATED: { ru: 'Это оценка, а не подтверждённое значение.', en: 'This is an estimate.' },
  UNAVAILABLE: {
    ru: 'Показатель сейчас недоступен.',
    en: 'The metric is not available right now.',
  },
}

/** Notes Core owes the reader about the numbers it shows; the model cannot drop them. */
export function trustLimitations(
  metrics: ReadonlyArray<Pick<MetricResult, 'trust'>>,
  locale: AskAeraLocale,
): string[] {
  return [
    ...new Set(
      metrics.flatMap((metric) => {
        const note = TRUST_NOTE[metric.trust]
        return note ? [note[locale]] : []
      }),
    ),
  ]
}

export function historyLimitation(
  asked: number,
  shown: number,
  locale: AskAeraLocale,
): string | null {
  if (shown >= asked) return null
  return locale === 'ru'
    ? `Доступная история короче запрошенной: показаны ${shown} дн.`
    : `Available history is shorter than asked: ${shown} days shown.`
}

const INVESTIGATION_LIMITS: Record<
  RevenueInvestigationDto['limitations'][number],
  { ru: string; en: string }
> = {
  REVENUE_UNAVAILABLE: { ru: 'Оплаченная выручка недоступна.', en: 'Paid revenue is unavailable.' },
  COMPARISON_UNAVAILABLE: {
    ru: 'Нет данных за прошлый период.',
    en: 'No data for the previous period.',
  },
  DEGRADED_REVENUE: { ru: 'Данные об оплатах неполные.', en: 'Payment data is incomplete.' },
  DECOMPOSITION_UNAVAILABLE: {
    ru: 'Разложение на объём и чек недоступно.',
    en: 'Volume/check split unavailable.',
  },
  UNKNOWN_AMOUNTS: {
    ru: 'У части оплат нет суммы.',
    en: 'Some payments have no amount.',
  },
  LOW_CHANNEL_COVERAGE: {
    ru: 'Канал известен не для всех оплат.',
    en: 'Channel is unknown for some payments.',
  },
  LOW_OWNER_COVERAGE: {
    ru: 'Менеджер известен не для всех оплат.',
    en: 'Owner is unknown for some payments.',
  },
  PIPELINE_DIMENSION_ABSENT: { ru: 'Воронки в данных нет.', en: 'No pipeline dimension.' },
  GROUPS_TRUNCATED: { ru: 'Показаны крупнейшие срезы.', en: 'Largest slices only.' },
}

/** «Почему упала выручка»: the total as a comparison, the top drivers as a table, Core caveats. */
export function investigationBlocks(
  report: RevenueInvestigationDto,
  days: number,
  locale: AskAeraLocale,
): AskBlockDto[] {
  const label = metricLabel('verified_paid_revenue', locale)
  const total: AskComparisonBlockDto = {
    type: 'comparison',
    metricKey: report.metricKey,
    label,
    unit: 'money',
    currency: report.currency,
    revenueType: 'VERIFIED_PAID_REVENUE',
    a: {
      label: locale === 'ru' ? 'Этот период' : 'This period',
      period: blockPeriod(report.period, days),
      value: report.total.currentMinor,
    },
    b: {
      label: locale === 'ru' ? 'Прошлый период' : 'Previous period',
      period: blockPeriod(report.comparisonPeriod, days),
      value: report.total.comparisonMinor,
    },
    delta: report.total.deltaMinor,
    deltaPct: deltaPct(report.total.currentMinor, report.total.comparisonMinor),
    trust: (report.total.trust as AskComparisonBlockDto['trust']) ?? 'DERIVED',
  }
  const drivers = [...report.drivers]
    .sort((a, b) => Math.abs(b.deltaMinor) - Math.abs(a.deltaMinor))
    .slice(0, 8)
  const dimension = (value: string) =>
    locale === 'ru'
      ? ({ channel: 'Канал', source: 'Источник', owner: 'Менеджер' } as Record<string, string>)[
          value
        ]
      : value
  const table: AskTableBlockDto = {
    type: 'table',
    title: locale === 'ru' ? 'Где изменение' : 'Where the change sits',
    columns: [
      { key: 'slice', label: locale === 'ru' ? 'Срез' : 'Slice', unit: 'text' },
      {
        key: 'current',
        label: locale === 'ru' ? 'Сейчас' : 'Now',
        unit: 'money',
        revenueType: 'VERIFIED_PAID_REVENUE',
      },
      {
        key: 'comparison',
        label: locale === 'ru' ? 'Было' : 'Before',
        unit: 'money',
        revenueType: 'VERIFIED_PAID_REVENUE',
      },
      {
        key: 'delta',
        label: locale === 'ru' ? 'Изменение' : 'Change',
        unit: 'money',
        revenueType: 'VERIFIED_PAID_REVENUE',
      },
    ],
    rows: drivers.map((driver) => ({
      slice: `${dimension(driver.dimension) ?? driver.dimension}: ${driver.label ?? driver.key}`,
      current: driver.currentMinor,
      comparison: driver.comparisonMinor,
      delta: driver.deltaMinor,
    })),
    currency: report.currency,
    total: report.drivers.length,
    truncated: report.drivers.length > drivers.length,
  }
  const caveats = caveatsBlock(report.sources, [
    locale === 'ru'
      ? 'Срезы показывают, где сосредоточено изменение, а не его причину.'
      : 'Slices show where the change sits, not its cause.',
    ...report.limitations.map((item) => INVESTIGATION_LIMITS[item][locale]),
  ])
  return [total, ...(drivers.length ? [table] : []), ...(caveats ? [caveats] : [])]
}

/** Follow-ups fitted to the kind of answer (plan §3.4), not the static four suggestions. */
export function followUpsFor(
  shape: 'number' | 'comparison' | 'list' | 'trend' | 'why' | 'table',
  domain: string,
  locale: AskAeraLocale,
): string[] {
  const ru: Record<string, string[]> = {
    'money:number': ['Сравни с прошлым периодом', 'Покажи динамику по дням', 'Почему изменилось?'],
    'money:comparison': ['Покажи динамику по дням', 'Почему изменилось?', 'А за 90 дней?'],
    'money:trend': ['Сравни с прошлым периодом', 'Почему изменилось?'],
    'money:why': ['Покажи динамику по дням', 'Какие сделки зависли?'],
    'money:table': ['Сравни с прошлым периодом', 'Покажи динамику по дням'],
    'deals:list': ['Какая конверсия воронки по этапам?', 'Сколько денег ждём в сделках?'],
    'deals:table': ['Какие сделки зависли?', 'Сколько денег ждём в сделках?'],
    'deals:number': ['Какие сделки зависли?', 'Какая конверсия воронки по этапам?'],
    'tasks:list': ['Кто из менеджеров просрочивает задачи?', 'Что просрочено?'],
    'tasks:table': ['Какие у меня задачи на сегодня?', 'Что просрочено?'],
    'tasks:number': ['Какие у меня задачи на сегодня?', 'Кто просрочивает задачи?'],
    'chats:list': ['Какие чаты без ответственного?', 'Что у меня в календаре сегодня?'],
    'calendar:list': ['Какие у меня задачи на сегодня?', 'На какие чаты мы не ответили?'],
    'service:table': ['Какие тикеты нарушили SLA?', 'О чём чаще всего жалуются клиенты?'],
    'service:list': ['Сколько тикетов нарушили SLA за неделю?'],
    'marketing:table': ['Сравни выручку с прошлым месяцем', 'Кто из клиентов платит больше всех?'],
    'leads:number': ['Какие лиды новые?', 'Какая конверсия воронки по этапам?'],
    'reminders:list': ['Сколько денег ждём в сделках?', 'Кто из клиентов платит больше всех?'],
    'sources:number': ['Что изменилось за неделю?'],
    'reports:list': ['Сколько мы заработали за месяц?'],
  }
  const en: Record<string, string[]> = {
    'money:number': [
      'Compare with the previous period',
      'Show the daily trend',
      'Why did it change?',
    ],
    'money:comparison': ['Show the daily trend', 'Why did it change?'],
    'money:trend': ['Compare with the previous period', 'Why did it change?'],
    'deals:list': ['Funnel conversion by stage?', 'How much is expected in deals?'],
    'tasks:list': ['Who misses task deadlines?', 'What is overdue?'],
  }
  const table = locale === 'ru' ? ru : en
  return (table[`${domain}:${shape}`] ?? table[`${domain}:number`] ?? []).slice(0, 4)
}
