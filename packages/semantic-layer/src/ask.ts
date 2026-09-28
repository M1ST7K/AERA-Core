import { metricDefinition, type AnalyticsDimension, type MetricKey } from '@aera/metrics'

export const ASK_PERIOD_PRESETS = [
  'request_default',
  'today',
  'yesterday',
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'last_7_days',
  'last_14_days',
  'last_30_days',
  'last_90_days',
] as const
export type AskPeriodPreset = (typeof ASK_PERIOD_PRESETS)[number]

type MetricPlanBase = {
  status: 'planned'
  metricKey: MetricKey
  dimensions: AnalyticsDimension[]
  periodPreset: AskPeriodPreset
}

export type AskAeraPlan =
  | (MetricPlanBase & {
      intent: 'metric_lookup'
      timeGrain: 'period'
      compare: false
    })
  | (MetricPlanBase & {
      intent: 'metric_comparison'
      timeGrain: 'period'
      compare: true
    })
  | (MetricPlanBase & {
      intent: 'metric_trend'
      timeGrain: 'day'
      compare: false
    })
  | {
      status: 'planned'
      intent: 'investigation_reason'
      metricKey: MetricKey | null
      dimensions: []
      periodPreset: AskPeriodPreset
      timeGrain: 'period'
      compare: true
    }
  | {
      status: 'planned'
      intent: 'data_quality'
      metricKey: null
      dimensions: []
      periodPreset: AskPeriodPreset
      timeGrain: 'period'
      compare: false
    }
  | {
      status: 'planned'
      intent: 'integration_health'
      metricKey: null
      dimensions: []
      periodPreset: AskPeriodPreset
      timeGrain: 'period'
      compare: false
    }
  | {
      status: 'unsupported'
      intent: 'unsupported'
      metricKey: null
      dimensions: []
      periodPreset: 'request_default'
      timeGrain: 'period'
      compare: false
      reason: 'QUESTION_NOT_UNDERSTOOD' | 'DIMENSION_NOT_SUPPORTED' | 'TIME_GRAIN_NOT_SUPPORTED'
    }

const METRIC_PATTERNS: ReadonlyArray<{ key: MetricKey; patterns: RegExp[] }> = [
  {
    key: 'revenue_attribution_coverage',
    patterns: [/атрибуц.*выруч/i, /источник.*выруч/i, /revenue attribution/i],
  },
  {
    key: 'avg_verified_revenue_per_completed',
    patterns: [/средн.*чек/i, /average (order )?value/i],
  },
  {
    key: 'verified_paid_revenue',
    patterns: [/оплачен.*выруч/i, /выручк/i, /оплат/i, /paid revenue/i, /revenue/i, /sales/i],
  },
  {
    key: 'lead_to_completed_rate',
    patterns: [/конверси.*(обращ|лид|заяв).*(заверш|сдел)/i, /lead.*conversion/i],
  },
  {
    key: 'cancellation_rate',
    patterns: [/дол.*отмен/i, /процент.*отмен/i, /cancellation rate/i],
  },
  {
    key: 'completed_outcomes',
    patterns: [/заверш.*(сдел|заказ|брон)/i, /completed (outcomes|orders|deals)/i],
  },
  {
    key: 'new_intents',
    patterns: [/обращен/i, /заявк/i, /нов.*лид/i, /new (intents|leads)/i],
  },
  { key: 'sessions', patterns: [/сесси/i, /посещен/i, /sessions/i] },
  { key: 'customers', patterns: [/клиент/i, /customers/i] },
]

function metricFromQuestion(question: string): MetricKey | null {
  return (
    METRIC_PATTERNS.find(({ patterns }) => patterns.some((pattern) => pattern.test(question)))
      ?.key ?? null
  )
}

function periodPresetFromQuestion(question: string): AskPeriodPreset {
  if (/сегодня|today/i.test(question)) return 'today'
  if (/вчера|yesterday/i.test(question)) return 'yesterday'
  if (/на этой недел|за эту недел|this week/i.test(question)) return 'this_week'
  if (/прошл(ая|ую|ой) недел|last week/i.test(question)) return 'last_week'
  if (/в этом месяц|этот месяц|за этот месяц|this month/i.test(question)) return 'this_month'
  if (/прошл(ый|ого|ом) месяц|last month/i.test(question)) return 'last_month'
  if (/\b7\s*(?:дн|день|дня|дней|day)/i.test(question)) return 'last_7_days'
  if (/\b14\s*(?:дн|день|дня|дней|day)/i.test(question)) return 'last_14_days'
  if (/\b30\s*(?:дн|день|дня|дней|day)/i.test(question)) return 'last_30_days'
  if (/\b90\s*(?:дн|день|дня|дней|day)/i.test(question)) return 'last_90_days'
  return 'request_default'
}

const wantsComparison = (question: string) =>
  /сравн|по сравнению|против|относительно|\bvs\b|versus|compare|changed?|изменил/i.test(question)

const wantsTrend = (question: string) =>
  /динамик|тренд|по дням|daily|trend|over time|time series/i.test(question)

const wantsReason = (question: string) =>
  /^(почему|из-за чего|что повлияло|why|what caused)/i.test(question.trim()) ||
  /причин|root cause/i.test(question)

const hasMovementLanguage = (question: string) =>
  /упал|паден|сниз|просел|вырос|рост|увелич|измен|скач|drop|declin|fell|increase|grew|change|spike/i.test(
    question,
  )

const wantsDataQuality = (question: string) =>
  /качество данных|проблем.*данн|данн.*устар|data quality|missing data|stale data/i.test(question)

const wantsIntegrationHealth = (question: string) =>
  /состояни.*интеграц|здоров.*интеграц|интеграц.*работ|синхронизац|подключени.*источник|integration health|sync status|connections? health/i.test(
    question,
  )

/** Builds a bounded semantic plan. Unknown wording never becomes a guessed metric or SQL. */
export function planAskAera(question: string): AskAeraPlan {
  const normalized = question.trim()
  if (/прогноз|спрогноз|будет ли|forecast|predict/i.test(normalized))
    return {
      status: 'unsupported',
      intent: 'unsupported',
      metricKey: null,
      dimensions: [],
      periodPreset: 'request_default',
      timeGrain: 'period',
      compare: false,
      reason: 'QUESTION_NOT_UNDERSTOOD',
    }

  const periodPreset = periodPresetFromQuestion(normalized)

  if (wantsDataQuality(normalized))
    return {
      status: 'planned',
      intent: 'data_quality',
      metricKey: null,
      dimensions: [],
      periodPreset,
      timeGrain: 'period',
      compare: false,
    }

  if (wantsIntegrationHealth(normalized))
    return {
      status: 'planned',
      intent: 'integration_health',
      metricKey: null,
      dimensions: [],
      periodPreset,
      timeGrain: 'period',
      compare: false,
    }

  const metricKey = metricFromQuestion(normalized)

  if (wantsReason(normalized)) {
    if (!metricKey || !hasMovementLanguage(normalized))
      return {
        status: 'unsupported',
        intent: 'unsupported',
        metricKey: null,
        dimensions: [],
        periodPreset: 'request_default',
        timeGrain: 'period',
        compare: false,
        reason: 'QUESTION_NOT_UNDERSTOOD',
      }
    return {
      status: 'planned',
      intent: 'investigation_reason',
      metricKey,
      dimensions: [],
      periodPreset,
      timeGrain: 'period',
      compare: true,
    }
  }

  if (!metricKey)
    return {
      status: 'unsupported',
      intent: 'unsupported',
      metricKey: null,
      dimensions: [],
      periodPreset: 'request_default',
      timeGrain: 'period',
      compare: false,
      reason: 'QUESTION_NOT_UNDERSTOOD',
    }

  const wantsChannels = /по канал|по источник|канал.*разрез|by channel/i.test(normalized)
  const dimensions: AnalyticsDimension[] = wantsChannels ? ['acquisition_channel'] : []
  const definition = metricDefinition(metricKey)!
  if (dimensions.some((dimension) => !definition.allowedDimensions.includes(dimension)))
    return {
      status: 'unsupported',
      intent: 'unsupported',
      metricKey: null,
      dimensions: [],
      periodPreset: 'request_default',
      timeGrain: 'period',
      compare: false,
      reason: 'DIMENSION_NOT_SUPPORTED',
    }

  if (wantsTrend(normalized)) {
    if (!definition.timeGrains.includes('day'))
      return {
        status: 'unsupported',
        intent: 'unsupported',
        metricKey: null,
        dimensions: [],
        periodPreset: 'request_default',
        timeGrain: 'period',
        compare: false,
        reason: 'TIME_GRAIN_NOT_SUPPORTED',
      }
    return {
      status: 'planned',
      intent: 'metric_trend',
      metricKey,
      dimensions: [],
      periodPreset,
      timeGrain: 'day',
      compare: false,
    }
  }

  if (wantsComparison(normalized))
    return {
      status: 'planned',
      intent: 'metric_comparison',
      metricKey,
      dimensions,
      periodPreset,
      timeGrain: 'period',
      compare: true,
    }

  return {
    status: 'planned',
    intent: 'metric_lookup',
    metricKey,
    dimensions,
    periodPreset,
    timeGrain: 'period',
    compare: false,
  }
}
