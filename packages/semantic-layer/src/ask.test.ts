import { describe, expect, it } from 'vitest'
import { planAskAera } from './ask'

describe('Ask AERA semantic planner', () => {
  it('plans a supported Russian metric question with a bounded dimension', () => {
    expect(planAskAera('Какая оплаченная выручка по каналам?')).toEqual({
      status: 'planned',
      intent: 'metric_lookup',
      metricKey: 'verified_paid_revenue',
      dimensions: ['acquisition_channel'],
      periodPreset: 'request_default',
      timeGrain: 'period',
      compare: false,
    })
  })

  it('plans deterministic temporal and comparison intents', () => {
    expect(planAskAera('Покажи динамику выручки за последние 30 дней')).toMatchObject({
      status: 'planned',
      intent: 'metric_trend',
      metricKey: 'verified_paid_revenue',
      periodPreset: 'last_30_days',
      timeGrain: 'day',
    })
    expect(planAskAera('Сравни выручку за эту неделю с прошлым периодом')).toMatchObject({
      status: 'planned',
      intent: 'metric_comparison',
      metricKey: 'verified_paid_revenue',
      periodPreset: 'this_week',
      compare: true,
    })
    expect(planAskAera('Какая выручка была вчера?')).toMatchObject({
      status: 'planned',
      metricKey: 'verified_paid_revenue',
      periodPreset: 'yesterday',
    })
  })

  it('plans cause, data-quality and integration-health questions without inventing SQL', () => {
    expect(planAskAera('Почему упала выручка?')).toMatchObject({
      status: 'planned',
      intent: 'investigation_reason',
      metricKey: 'verified_paid_revenue',
    })
    expect(planAskAera('Какие сейчас проблемы с качеством данных?')).toMatchObject({
      status: 'planned',
      intent: 'data_quality',
      metricKey: null,
    })
    expect(planAskAera('Какое состояние интеграций и синхронизации?')).toMatchObject({
      status: 'planned',
      intent: 'integration_health',
      metricKey: null,
    })
  })

  it('does not guess a metric from an unknown question', () => {
    expect(planAskAera('Почему клиенты любят наш бренд?')).toMatchObject({
      status: 'unsupported',
      reason: 'QUESTION_NOT_UNDERSTOOD',
      metricKey: null,
    })
    expect(planAskAera('Расскажи что-нибудь интересное')).toMatchObject({
      status: 'unsupported',
      reason: 'QUESTION_NOT_UNDERSTOOD',
      metricKey: null,
    })
  })

  it('keeps forecasts unsupported and rejects unsupported day grain', () => {
    expect(planAskAera('Какой будет прогноз выручки?')).toMatchObject({
      status: 'unsupported',
      reason: 'QUESTION_NOT_UNDERSTOOD',
    })
    expect(planAskAera('Покажи динамику клиентов')).toMatchObject({
      status: 'unsupported',
      reason: 'TIME_GRAIN_NOT_SUPPORTED',
    })
  })

  it('rejects a requested dimension outside the metric registry', () => {
    expect(planAskAera('Сколько клиентов по каналам?')).toMatchObject({
      status: 'unsupported',
      reason: 'DIMENSION_NOT_SUPPORTED',
    })
  })
})
