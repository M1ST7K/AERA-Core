import { describe, expect, it } from 'vitest'
import { salesGoalPace, salesMonthStart, salesPeriodBounds } from './sales-pace'

describe('sales periods', () => {
  it('bounds months and quarters in UTC and rejects non-starts', () => {
    expect(salesPeriodBounds('month', '2026-12-01')).toEqual({
      from: '2026-12-01T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
    })
    expect(salesPeriodBounds('quarter', '2026-10-01')).toEqual({
      from: '2026-10-01T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
    })
    expect(salesPeriodBounds('quarter', '2026-11-01')).toBeNull()
    expect(salesPeriodBounds('month', '2026-11-02')).toBeNull()
    expect(salesPeriodBounds('month', '2026-13-01')).toBeNull()
    expect(salesMonthStart('2026-02')).toBe('2026-02-01')
    expect(salesMonthStart('2026-2')).toBeNull()
  })
})

describe('sales goal pace', () => {
  const period = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-31T00:00:00.000Z' }
  const mid = new Date('2026-10-16T00:00:00.000Z')

  it('compares the actual with a linear target', () => {
    expect(salesGoalPace({ target: 300, actual: 150, ...period, now: mid })).toEqual({
      expectedByNow: 150,
      attainment: 0.5,
      pace: 'on_track',
    })
    expect(salesGoalPace({ target: 300, actual: 100, ...period, now: mid }).pace).toBe('behind')
    expect(salesGoalPace({ target: 300, actual: 200, ...period, now: mid }).pace).toBe('ahead')
  })

  it('keeps an unknown actual unknown and clamps outside the period', () => {
    expect(salesGoalPace({ target: 300, actual: null, ...period, now: mid })).toEqual({
      expectedByNow: 150,
      attainment: null,
      pace: null,
    })
    const before = new Date('2026-09-01T00:00:00.000Z')
    expect(salesGoalPace({ target: 300, actual: 0, ...period, now: before })).toMatchObject({
      expectedByNow: 0,
      pace: 'on_track',
    })
    const after = new Date('2026-12-01T00:00:00.000Z')
    expect(salesGoalPace({ target: 300, actual: 310, ...period, now: after }).expectedByNow).toBe(
      300,
    )
  })
})
