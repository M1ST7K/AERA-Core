import { describe, expect, it } from 'vitest'
import {
  isRegistrationTrialClock,
  projectRegistrationTrial,
  registrationTrialEndsAt,
  TRIAL_DURATION_MS,
} from './trial'

const startedAt = new Date('2026-11-03T12:00:00.000Z')

describe('registration trial clock', () => {
  it('ends exactly 7 × 24h UTC after start', () => {
    expect(TRIAL_DURATION_MS).toBe(604_800_000)
    expect(registrationTrialEndsAt(startedAt).toISOString()).toBe('2026-11-10T12:00:00.000Z')
  })

  it('rejects a clock that is not a 7 × 24h window', () => {
    expect(
      isRegistrationTrialClock({
        startedAt: '2026-11-03T12:00:00.000Z',
        endsAt: '2026-11-10T12:00:00.000Z',
      }),
    ).toBe(true)
    expect(
      isRegistrationTrialClock({
        startedAt: '2026-11-03T00:00:00.000Z',
        endsAt: '2026-11-10T00:00:00.000Z',
      }),
    ).toBe(true)
    expect(
      isRegistrationTrialClock({
        startedAt: '2026-11-03T12:00:00.000Z',
        endsAt: '2026-11-10T00:00:00.000Z',
      }),
    ).toBe(false)
  })

  it('never returns negative remaining time', () => {
    const clock = {
      startedAt: '2026-11-03T12:00:00.000Z',
      endsAt: '2026-11-10T12:00:00.000Z',
    }
    expect(projectRegistrationTrial(clock, new Date('2026-11-03T12:00:00.000Z')).remainingMs).toBe(
      TRIAL_DURATION_MS,
    )
    expect(projectRegistrationTrial(clock, new Date('2026-11-11T00:00:00.000Z')).remainingMs).toBe(
      0,
    )
  })
})
