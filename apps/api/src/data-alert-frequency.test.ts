import { describe, expect, it } from 'vitest'
import {
  DATA_ALERT_INTERVAL_MINUTES,
  dataAlertInterval,
  dataAlertIntervalLabel,
  isDataAlertDue,
  isDataAlertIntervalMinutes,
} from './data-alert-frequency'

describe('messenger data-alert frequency', () => {
  it('accepts only the published intervals, not arbitrary or string values', () => {
    expect(DATA_ALERT_INTERVAL_MINUTES).toEqual([10, 30, 60, 180, 360, 720, 1440])
    for (const minutes of DATA_ALERT_INTERVAL_MINUTES)
      expect(isDataAlertIntervalMinutes(minutes)).toBe(true)
    for (const invalid of [0, 1, 5, 11, 59, 1441, Infinity, '60', null, undefined])
      expect(isDataAlertIntervalMinutes(invalid)).toBe(false)
    expect(dataAlertInterval(undefined)).toBe(10)
    expect(dataAlertInterval(60)).toBe(60)
    expect(dataAlertInterval(0)).toBe(10)
  })

  it('uses a rolling interval instead of a wall-clock bucket', () => {
    const at = new Date('2026-11-16T14:30:00Z')
    const prior = '2026-11-16T14:00:00Z'
    expect(isDataAlertDue(null, 60, at)).toBe(true)
    expect(isDataAlertDue(prior, 10, at)).toBe(true)
    expect(isDataAlertDue(prior, 30, at)).toBe(true)
    expect(isDataAlertDue(prior, 60, at)).toBe(false)
    expect(isDataAlertDue('2026-11-16T14:29:59Z', 10, at)).toBe(false)
    expect(isDataAlertDue('2026-11-16T15:00:00Z', 10, at)).toBe(false)
    expect(isDataAlertDue('invalid', 10, at)).toBe(true)
  })

  it('prints short and bilingual interval labels', () => {
    expect(dataAlertIntervalLabel(10, 'ru')).toBe('10 мин')
    expect(dataAlertIntervalLabel(180, 'ru')).toBe('3 ч')
    expect(dataAlertIntervalLabel(1440, 'ru')).toBe('24 часа')
    expect(dataAlertIntervalLabel(60, 'en')).toBe('1 h')
  })
})
