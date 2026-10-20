import { describe, expect, it } from 'vitest'
import { resolveProductAccess } from './effective-access'
import { aiAllowanceBucket, deriveFreeAccessStatus, projectFreeAccess } from './free-access'

describe('FreeAccess authority', () => {
  it('exhausts Ask quota without converting product access to READ_ONLY', () => {
    expect(deriveFreeAccessStatus({ paid: false, remaining: 0 })).toBe('EXHAUSTED')
    expect(
      resolveProductAccess({
        workspaceStatus: 'active',
        onboardingStage: 'activated',
        access: {
          mode: 'FULL',
          reason: 'FREE_ACCESS',
          source: 'FREE_ACCESS',
          effectiveUntil: null,
          subscriptionStatus: null,
        },
        freeAccessStatus: 'EXHAUSTED',
      }),
    ).toBe('FREE')
  })

  it('marks paid workspaces converted and paid product access', () => {
    const row = projectFreeAccess({
      workspaceId: 'ws_1',
      activatedAt: '2026-10-19T00:00:00.000Z',
      firstBriefGeneratedAt: '2026-10-19T01:00:00.000Z',
      firstBriefViewedAt: '2026-10-19T02:00:00.000Z',
      paid: true,
      limit: 15,
      used: 4,
    })
    expect(row).toMatchObject({
      status: 'CONVERTED',
      aiLimit: 15,
      aiUsed: 4,
      aiRemaining: 11,
    })
    expect(
      resolveProductAccess({
        access: {
          mode: 'FULL',
          reason: 'PAID_PERIOD_ACTIVE',
          source: 'PAID_SUBSCRIPTION',
          effectiveUntil: '2026-11-01T00:00:00.000Z',
          subscriptionStatus: 'ACTIVE',
        },
      }),
    ).toBe('PAID')
  })

  it('assigns allowance buckets from the meter, not from client arithmetic', () => {
    expect(aiAllowanceBucket({ paid: false, planAllowance: 15, usedAfterConsume: 1 })).toBe(
      'FREE_ALLOWANCE',
    )
    expect(aiAllowanceBucket({ paid: true, planAllowance: 500, usedAfterConsume: 10 })).toBe(
      'PAID_PLAN_ALLOWANCE',
    )
    expect(aiAllowanceBucket({ paid: true, planAllowance: 500, usedAfterConsume: 501 })).toBe(
      'ADDON_ALLOWANCE',
    )
  })
})
