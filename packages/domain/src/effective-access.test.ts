import { describe, expect, it } from 'vitest'
import type { SubscriptionAccessState, TrialGrant } from './index'
import { isWorkspaceFrozen, resolveEffectiveAccess } from './index'

const now = new Date('2026-10-19T12:00:00.000Z')
const workspaceId = 'ws_access'

const subscription = (
  status: SubscriptionAccessState['status'],
  currentPeriodEnd: string | null,
): SubscriptionAccessState => ({ workspaceId, status, currentPeriodEnd })

const historicalTrial: TrialGrant = {
  id: 'trial_access',
  workspaceId,
  granteeUserId: 'usr_access',
  trigger: 'FIRST_INTEGRATION_ACTIVATED',
  sourceConnectionId: 'conn_access',
  sourceSyncJobId: 'job_access',
  grantedAt: '2026-10-01T00:00:00.000Z',
  expiresAt: '2026-10-08T00:00:00.000Z',
}

describe('Revenue Control effective access', () => {
  it('grants a valid paid period with paid authority', () => {
    expect(
      resolveEffectiveAccess({
        subscription: subscription('ACTIVE', '2026-11-01T00:00:00.000Z'),
        now,
      }),
    ).toEqual({
      mode: 'FULL',
      reason: 'PAID_PERIOD_ACTIVE',
      source: 'PAID_SUBSCRIPTION',
      effectiveUntil: '2026-11-01T00:00:00.000Z',
      subscriptionStatus: 'ACTIVE',
    })
  })

  it('gives a workspace with no subscription the no-card free baseline', () => {
    expect(resolveEffectiveAccess({ now })).toEqual({
      mode: 'FULL',
      reason: 'FREE_ACCESS',
      source: 'FREE_ACCESS',
      effectiveUntil: null,
      subscriptionStatus: null,
    })
  })

  it.each(['NONE', 'TRIALING', 'CANCELED', 'EXPIRED'] as const)(
    'falls back to free access for non-active subscription status %s',
    (status) => {
      expect(resolveEffectiveAccess({ subscription: subscription(status, null), now })).toEqual({
        mode: 'FULL',
        reason: 'FREE_ACCESS',
        source: 'FREE_ACCESS',
        effectiveUntil: null,
        subscriptionStatus: status,
      })
    },
  )

  it('puts PAST_DUE and GRACE_PERIOD into READ_ONLY without freezing the workspace', () => {
    expect(
      resolveEffectiveAccess({
        subscription: subscription('PAST_DUE', '2026-11-01T00:00:00.000Z'),
        now,
      }),
    ).toEqual({
      mode: 'READ_ONLY',
      reason: 'PAID_PAST_DUE',
      source: 'PAID_SUBSCRIPTION',
      effectiveUntil: '2026-11-01T00:00:00.000Z',
      subscriptionStatus: 'PAST_DUE',
    })
    expect(
      resolveEffectiveAccess({
        subscription: subscription('GRACE_PERIOD', '2026-11-01T00:00:00.000Z'),
        now,
      }),
    ).toMatchObject({ mode: 'READ_ONLY', reason: 'PAID_GRACE_PERIOD' })
  })

  it('falls back to free access when an ACTIVE paid period is expired, missing or malformed', () => {
    for (const currentPeriodEnd of [
      '2026-10-19T11:59:59.999Z',
      now.toISOString(),
      null,
      'not-a-date',
    ]) {
      expect(
        resolveEffectiveAccess({ subscription: subscription('ACTIVE', currentPeriodEnd), now }),
      ).toMatchObject({
        mode: 'FULL',
        reason: 'FREE_ACCESS',
        source: 'FREE_ACCESS',
        effectiveUntil: null,
        subscriptionStatus: 'ACTIVE',
      })
    }
  })

  it('does not use historical TrialGrant as current access authority', () => {
    expect(resolveEffectiveAccess({ trialGrant: historicalTrial, now })).toEqual({
      mode: 'FULL',
      reason: 'FREE_ACCESS',
      source: 'FREE_ACCESS',
      effectiveUntil: null,
      subscriptionStatus: null,
    })

    expect(
      resolveEffectiveAccess({
        trialGrant: { ...historicalTrial, grantedAt: 'invalid', expiresAt: 'invalid' },
        now,
      }),
    ).toMatchObject({ reason: 'FREE_ACCESS', source: 'FREE_ACCESS' })
  })

  it('does not start or end access from the server clock when the workspace is free', () => {
    expect(resolveEffectiveAccess({ now: new Date('invalid') })).toEqual({
      mode: 'FULL',
      reason: 'FREE_ACCESS',
      source: 'FREE_ACCESS',
      effectiveUntil: null,
      subscriptionStatus: null,
    })
  })

  it('grants FULL from a registration 7×24h clock and paywalls after it with no debt', () => {
    const trialing: SubscriptionAccessState = {
      workspaceId,
      status: 'TRIALING',
      currentPeriodEnd: null,
      trialStartedAt: '2026-10-19T12:00:00.000Z',
      trialEndsAt: '2026-10-26T12:00:00.000Z',
    }
    expect(resolveEffectiveAccess({ subscription: trialing, now })).toEqual({
      mode: 'FULL',
      reason: 'TRIAL_ACTIVE',
      source: 'TRIAL_GRANT',
      effectiveUntil: '2026-10-26T12:00:00.000Z',
      subscriptionStatus: 'TRIALING',
    })
    expect(
      resolveEffectiveAccess({
        subscription: trialing,
        now: new Date('2026-10-26T12:00:00.000Z'),
      }),
    ).toEqual({
      mode: 'BLOCKED',
      reason: 'TRIAL_EXPIRED',
      source: 'TRIAL_GRANT',
      effectiveUntil: '2026-10-26T12:00:00.000Z',
      subscriptionStatus: 'EXPIRED',
    })
    // Once AERA 2.0 is on sale the trial ends in the permanent Free plan, never a lock.
    expect(
      resolveEffectiveAccess({
        subscription: { ...trialing, aera2OnSale: true },
        now: new Date('2026-10-26T12:00:00.000Z'),
      }),
    ).toMatchObject({ mode: 'FULL', reason: 'FREE_ACCESS', source: 'FREE_ACCESS' })
  })
})

describe('Revenue Control commercial freeze', () => {
  it('never freezes an active workspace because a historical TrialGrant row exists', () => {
    const free = resolveEffectiveAccess({
      subscription: subscription('EXPIRED', null),
      trialGrant: historicalTrial,
      now,
    })

    expect(
      isWorkspaceFrozen({ access: free, onboardingStage: 'activated', trialGranted: true }),
    ).toBe(false)
  })

  it('freezes product data after an unpaid registration trial ends', () => {
    const expired = resolveEffectiveAccess({
      subscription: {
        workspaceId,
        status: 'TRIALING',
        currentPeriodEnd: null,
        trialStartedAt: '2026-10-01T12:00:00.000Z',
        trialEndsAt: '2026-10-08T12:00:00.000Z',
      },
      now,
    })
    expect(
      isWorkspaceFrozen({ access: expired, onboardingStage: 'activated', trialGranted: true }),
    ).toBe(true)
  })
})
