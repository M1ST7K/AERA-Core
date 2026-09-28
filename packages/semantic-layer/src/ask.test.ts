import { describe, expect, it } from 'vitest'
import { planAskAera } from './ask'

describe('Ask AERA semantic planner', () => {
  it('plans a supported Russian metric question with a bounded dimension', () => {
    expect(planAskAera('Какая оплаченная выручка по каналам?')).toEqual({
      status: 'planned',
      intent: 'metric_lookup',
      metricKey: 'verified_paid_revenue',
      dimensions: ['acquisition_channel'],
    })
  })

  it('does not guess a metric from an unknown question', () => {
    expect(planAskAera('Почему клиенты любят наш бренд?')).toMatchObject({
      status: 'unsupported',
      reason: 'QUESTION_NOT_UNDERSTOOD',
      metricKey: null,
    })
  })

  it('does not reinterpret forecasts or unsupported trends as current values', () => {
    expect(planAskAera('Какой будет прогноз выручки?')).toMatchObject({
      status: 'unsupported',
      reason: 'QUESTION_NOT_UNDERSTOOD',
    })
    expect(planAskAera('Покажи динамику выручки')).toMatchObject({
      status: 'unsupported',
      reason: 'QUESTION_NOT_UNDERSTOOD',
    })
  })

  it('rejects a requested dimension outside the metric registry', () => {
    expect(planAskAera('Сколько клиентов по каналам?')).toMatchObject({
      status: 'unsupported',
      reason: 'DIMENSION_NOT_SUPPORTED',
    })
  })
})
