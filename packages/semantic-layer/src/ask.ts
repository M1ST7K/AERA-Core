import { metricDefinition, type AnalyticsDimension, type MetricKey } from '@aera/metrics'

export type AskAeraPlan =
  | {
      status: 'planned'
      intent: 'metric_lookup'
      metricKey: MetricKey
      dimensions: AnalyticsDimension[]
    }
  | {
      status: 'unsupported'
      intent: 'unsupported'
      metricKey: null
      dimensions: []
      reason: 'QUESTION_NOT_UNDERSTOOD' | 'DIMENSION_NOT_SUPPORTED'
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
    patterns: [/оплачен.*выруч/i, /выручк/i, /оплат/i, /paid revenue/i, /revenue/i],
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

/** Builds a bounded semantic plan. Unknown wording never becomes a guessed metric. */
export function planAskAera(question: string): AskAeraPlan {
  const normalized = question.trim()
  if (
    /^(почему|зачем|как улучшить|why|how can)/i.test(normalized) ||
    /прогноз|спрогноз|будет|динамик|тренд|forecast|predict|trend/i.test(normalized)
  )
    return {
      status: 'unsupported',
      intent: 'unsupported',
      metricKey: null,
      dimensions: [],
      reason: 'QUESTION_NOT_UNDERSTOOD',
    }
  const match = METRIC_PATTERNS.find(({ patterns }) =>
    patterns.some((pattern) => pattern.test(normalized)),
  )
  if (!match)
    return {
      status: 'unsupported',
      intent: 'unsupported',
      metricKey: null,
      dimensions: [],
      reason: 'QUESTION_NOT_UNDERSTOOD',
    }

  const wantsChannels = /по канал|по источник|канал.*разрез|by channel/i.test(normalized)
  const dimensions: AnalyticsDimension[] = wantsChannels ? ['acquisition_channel'] : []
  const definition = metricDefinition(match.key)!
  if (dimensions.some((dimension) => !definition.allowedDimensions.includes(dimension)))
    return {
      status: 'unsupported',
      intent: 'unsupported',
      metricKey: null,
      dimensions: [],
      reason: 'DIMENSION_NOT_SUPPORTED',
    }

  return { status: 'planned', intent: 'metric_lookup', metricKey: match.key, dimensions }
}
