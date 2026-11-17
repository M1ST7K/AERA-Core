import { describe, expect, it } from 'vitest'
import type { MetricResult } from '@aera/domain'
import { buildFunnel, type MetricKey } from './analyze'

/** Independent period aggregates have no shared record-ID cohort in this API. */
const metric = (value: number | null, availability: 'available' | 'unavailable' = 'available') =>
  ({ value, availability, trust: 'OBSERVED' } as MetricResult)

function input(sessions: number | null, intents: number, committed: number, completed: number) {
  return {
    sessions: metric(sessions, sessions === null ? 'unavailable' : 'available'),
    new_intents: metric(intents),
    committed_outcomes: metric(committed),
    completed_outcomes: metric(completed),
    verified_paid_revenue: metric(null, 'unavailable'),
  } as unknown as Record<MetricKey, MetricResult>
}

describe('dashboard funnel is an aggregate stage summary, not verified conversion', () => {
  it('does not describe 33 website visits and 43 CRM enquiries as 130.3% conversion', () => {
    const stages = buildFunnel(input(33, 43, 43, 41), [], [], 0)
    expect(stages.map(({ key, value }) => ({ key, value }))).toEqual([
      { key: 'sessions', value: 33 },
      { key: 'intents', value: 43 },
      { key: 'committed', value: 43 },
      { key: 'completed', value: 41 },
    ])
    expect(stages.every((stage) => stage.conversionFromPrevious === null)).toBe(true)
  })

  it('does not invent a 70% conversion just because the independent counts decrease', () => {
    const stages = buildFunnel(input(100, 70, 60, 58), [], [], 0)
    expect(stages).toHaveLength(4)
    expect(stages.map((stage) => stage.conversionFromPrevious)).toEqual([null, null, null, null])
  })

  it('keeps CRM-only stage counts, but gives no conversion without cohort provenance', () => {
    const stages = buildFunnel(input(null, 20, 19, 18), [], [], 0)
    expect(stages.map((stage) => stage.key)).toEqual(['intents', 'committed', 'completed'])
    expect(stages.map((stage) => stage.conversionFromPrevious)).toEqual([null, null, null])
  })
})
