import { describe, expect, it } from 'vitest'
import { parsePeriods, PeriodError } from './period'

describe('reporting period calendar boundaries', () => {
  const now = new Date('2026-11-23T12:00:00.000Z')

  it('rejects impossible dates and rollover timestamps instead of silently changing the range', () => {
    for (const invalid of [
      '2026-02-30',
      '2026-02-30T00:00:00.000Z',
      '2026-11-31T00:00:00Z',
      '2026-11-23T24:00:00Z',
      '2026-11-23T12:60:00Z',
      '11/23/2026',
      '2026-11-23T12:00:00',
    ]) {
      expect(() => parsePeriods(
        { from: '2026-02-28T00:00:00.000Z', to: invalid },
        now,
        365,
      )).toThrow(PeriodError)
    }
  })

  it('preserves UTC, explicit timezone offsets and leap-day ranges', () => {
    const leap = parsePeriods(
      { from: '2024-02-29T00:00:00+03:00', to: '2024-03-01T00:00:00+03:00' },
      new Date('2024-03-03T12:00:00.000Z'),
      90,
    )
    expect(leap.period).toEqual({
      from: '2024-02-28T21:00:00.000Z',
      to: '2024-02-29T21:00:00.000Z',
    })
    expect(leap.comparison.to).toBe(leap.period.from)

    const dateOnly = parsePeriods(
      { from: '2026-11-21', to: '2026-11-23' },
      now,
      90,
    )
    expect(dateOnly.period.from).toBe('2026-11-21T00:00:00.000Z')
    expect(dateOnly.period.to).toBe('2026-11-23T00:00:00.000Z')
  })

  it('keeps the entitlement window length and future boundary guards', () => {
    expect(() => parsePeriods({ from: '2026-10-01', to: '2026-11-23' }, now, 30))
      .toThrow(PeriodError)
    expect(() => parsePeriods({ from: '2026-11-22', to: '2026-11-26' }, now, 90))
      .toThrow(PeriodError)
  })
})
