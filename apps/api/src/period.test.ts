import { describe, expect, it } from 'vitest'
import { naturalPeriodQuery, parsePeriods } from './period'

describe('natural Ask AERA periods', () => {
  const now = new Date('2026-09-28T08:30:00.000Z')

  it('resolves calendar presets in the workspace timezone', () => {
    expect(naturalPeriodQuery('today', now, 'Europe/Helsinki')).toEqual({
      from: '2026-09-27T21:00:00.000Z',
      to: now.toISOString(),
    })
    expect(naturalPeriodQuery('yesterday', now, 'Europe/Helsinki')).toEqual({
      from: '2026-09-26T21:00:00.000Z',
      to: '2026-09-27T21:00:00.000Z',
    })
    expect(naturalPeriodQuery('this_week', now, 'Europe/Helsinki')).toEqual({
      from: '2026-09-27T21:00:00.000Z',
      to: now.toISOString(),
    })
  })

  it('resolves full previous week/month and rolling-day presets', () => {
    expect(naturalPeriodQuery('last_week', now, 'Europe/Helsinki')).toEqual({
      from: '2026-09-20T21:00:00.000Z',
      to: '2026-09-27T21:00:00.000Z',
    })
    expect(naturalPeriodQuery('last_month', now, 'Europe/Helsinki')).toEqual({
      from: '2026-07-31T21:00:00.000Z',
      to: '2026-08-31T21:00:00.000Z',
    })
    expect(naturalPeriodQuery('last_14_days', now, 'Europe/Helsinki')).toEqual({ days: '14' })
  })

  it('keeps comparison periods equal in duration and entitlement bounded', () => {
    const query = naturalPeriodQuery('last_week', now, 'Europe/Helsinki')
    const periods = parsePeriods(query, now, 90)
    expect(Date.parse(periods.period.to) - Date.parse(periods.period.from)).toBe(7 * 86_400_000)
    expect(Date.parse(periods.comparison.to) - Date.parse(periods.comparison.from)).toBe(
      7 * 86_400_000,
    )
  })
})
