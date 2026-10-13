import { describe, expect, it } from 'vitest'
import {
  accessModeMessageKey,
  accessSourceMessageKey,
  formatCommercialDate,
  subscriptionStatusMessageKey,
} from './commercial-projection'

describe('Desktop commercial projection presentation', () => {
  it('maps only known effective-access modes to explicit labels', () => {
    expect(accessModeMessageKey('FULL')).toBe('settings.access.FULL')
    expect(accessModeMessageKey('READ_ONLY')).toBe('settings.access.READ_ONLY')
    expect(accessModeMessageKey('BLOCKED')).toBe('settings.access.BLOCKED')
    expect(accessModeMessageKey('FUTURE_MODE')).toBe('settings.access.UNKNOWN')
  })

  it('keeps access source and subscription status fail-neutral for future values', () => {
    expect(accessSourceMessageKey('PAID_SUBSCRIPTION')).toBe(
      'settings.accessSource.PAID_SUBSCRIPTION',
    )
    expect(accessSourceMessageKey('TRIAL_GRANT')).toBe('settings.accessSource.TRIAL_GRANT')
    expect(accessSourceMessageKey('FUTURE_SOURCE')).toBe('settings.accessSource.UNKNOWN')

    expect(subscriptionStatusMessageKey(null)).toBe('settings.subscription.NONE')
    expect(subscriptionStatusMessageKey('ACTIVE')).toBe('settings.subscription.ACTIVE')
    expect(subscriptionStatusMessageKey('FUTURE_STATUS')).toBe('settings.subscription.UNKNOWN')
  })

  it('formats only valid server timestamps', () => {
    expect(formatCommercialDate(null)).toBeNull()
    expect(formatCommercialDate('not-a-date')).toBeNull()
    expect(formatCommercialDate('2026-10-13T10:00:00.000Z', 'en-US')).toBe('Oct 13, 2026')
  })
})
