import { describe, expect, it } from 'vitest'
import { localDay } from './metric-catalog'

describe('source metric calendar day formatting', () => {
  it('keeps the workspace time zone for UTC, positive and negative offsets', () => {
    const stamp = '2026-11-23T01:30:00.000Z'
    for (let i = 0; i < 10; i += 1) {
      expect(localDay(stamp, 'UTC')).toBe('2026-11-23')
      expect(localDay(stamp, 'Europe/Moscow')).toBe('2026-11-23')
      expect(localDay(stamp, 'America/New_York')).toBe('2026-11-22')
    }
  })

  it('respects daylight saving transitions after reusing the formatter', () => {
    expect(localDay('2026-03-08T06:59:59.000Z', 'America/New_York')).toBe('2026-03-08')
    expect(localDay('2026-03-08T07:00:00.000Z', 'America/New_York')).toBe('2026-03-08')
    expect(localDay('2026-11-01T04:59:59.000Z', 'America/New_York')).toBe('2026-11-01')
    expect(localDay('2026-11-01T06:00:00.000Z', 'America/New_York')).toBe('2026-11-01')
  })

  it('retains the existing ISO prefix fallback for an invalid time zone', () => {
    expect(localDay('2026-11-23T08:00:00.000Z', 'Untrusted/Zone')).toBe('2026-11-23')
  })
})
