import { describe, expect, it } from 'vitest'
import {
  TRIAL_DURATION_DAYS,
  TRIAL_INELIGIBLE,
  TRIAL_NOT_STARTED,
  trialEndsAt,
  trialSnapshot,
  type TrialGrant,
} from './trial'

describe('trial domain', () => {
  it('uses the canonical seven-day duration', () => {
    const startedAt = '2026-09-29T10:00:00.000Z'
    expect(TRIAL_DURATION_DAYS).toBe(7)
    expect(trialEndsAt(startedAt)).toBe('2026-10-06T10:00:00.000Z')
  })

  it('reports whole remaining calendar days without going negative', () => {
    const grant: TrialGrant = {
      id: 'trial_1',
      userId: 'user_1',
      workspaceId: 'ws_1',
      startedAt: '2026-09-29T10:00:00.000Z',
      endsAt: '2026-10-06T10:00:00.000Z',
      endedAt: null,
      source: 'FIRST_INTEGRATION_ACTIVATED',
      createdAt: '2026-09-29T10:00:00.000Z',
    }

    expect(trialSnapshot(grant, new Date('2026-09-29T10:00:00.000Z'))).toEqual({
      status: 'TRIALING',
      startedAt: grant.startedAt,
      endsAt: grant.endsAt,
      daysRemaining: 7,
    })

    expect(trialSnapshot(grant, new Date('2026-10-06T09:59:59.999Z')).daysRemaining).toBe(1)
    expect(trialSnapshot(grant, new Date('2026-10-06T10:00:00.000Z'))).toEqual({
      status: 'EXPIRED',
      startedAt: grant.startedAt,
      endsAt: grant.endsAt,
      daysRemaining: 0,
    })
    expect(trialSnapshot(grant, new Date('2026-10-10T10:00:00.000Z')).daysRemaining).toBe(0)
  })

  it('keeps not-started and ineligible states distinct', () => {
    expect(TRIAL_NOT_STARTED).toEqual({
      status: 'NOT_STARTED',
      startedAt: null,
      endsAt: null,
      daysRemaining: null,
    })
    expect(TRIAL_INELIGIBLE).toEqual({
      status: 'INELIGIBLE',
      startedAt: null,
      endsAt: null,
      daysRemaining: null,
    })
  })
})
