import { describe, expect, it } from 'vitest'
import type { SubscriptionAccessState, TrialGrant } from './index'
import { resolveEffectiveAccess } from './index'

const now = new Date('2026-10-12T12:00:00.000Z')
const workspaceId = 'ws_access'

const subscription = (
  status: SubscriptionAccessState['status'],
  currentPeriodEnd: string | null,
): SubscriptionAccessState => ({ workspaceId, status, currentPeriodEnd })

const trial = (expiresAt: string, grantedAt = '2026-10-10T12:00:00.000Z'): TrialGrant => ({
  id: 'trial_access',
  workspaceId,
  granteeUserId: 'usr_access',
  trigger: 'FIRST_INTEGRATION_ACTIVATED',
  sourceConnectionId: 'conn_access',
  sourceSyncJobId: 'job_access',
  grantedAt,
  expiresAt,
})

describe('resolveEffectiveAccess', () => {
  it('grants paid FULL access until but not including currentPeriodEnd', () => {
    expect(
      resolveEffectiveAccess({
        subscription: subscription('ACTIVE', '2026-10-12T12:00:00.001Z'),
        now,
      }),
    ).toEqual({
      mode: 'FULL',
      reason: 'PAID_PERIOD_ACTIVE',
      source: 'PAID_SUBSCRIPTION',
      effectiveUntil: '2026-10-12T12:00:00.001Z',
      subscriptionStatus: 'ACTIVE',
    })

    expect(
      resolveEffectiveAccess({
        subscription: subscription('ACTIVE', now.toISOString()),
        now,
      }),
    ).toMatchObject({ mode: 'BLOCKED', reason: 'PAID_PERIOD_EXPIRED' })
  })

  it('never trusts stale ACTIVE past the paid period boundary', () => {
    expect(
      resolveEffectiveAccess({
        subscription: subscription('ACTIVE', '2026-10-12T11:59:59.999Z'),
        now,
      }),
    ).toEqual({
      mode: 'BLOCKED',
      reason: 'PAID_PERIOD_EXPIRED',
      source: 'PAID_SUBSCRIPTION',
      effectiveUntil: null,
      subscriptionStatus: 'ACTIVE',
    })
  })

  it('allows an independently valid immutable trial when stale ACTIVE paid authority has ended', () => {
    expect(
      resolveEffectiveAccess({
        subscription: subscription('ACTIVE', '2026-10-12T11:00:00.000Z'),
        trialGrant: trial('2026-10-12T12:00:00.001Z'),
        now,
      }),
    ).toMatchObject({
      mode: 'FULL',
      reason: 'TRIAL_ACTIVE',
      source: 'TRIAL_GRANT',
      effectiveUntil: '2026-10-12T12:00:00.001Z',
      subscriptionStatus: 'ACTIVE',
    })
  })

  it('fails closed on ACTIVE with a missing or invalid paid period unless trial authority is live', () => {
    expect(
      resolveEffectiveAccess({ subscription: subscription('ACTIVE', null), now }),
    ).toMatchObject({ mode: 'BLOCKED', reason: 'PAID_PERIOD_MISSING' })

    expect(
      resolveEffectiveAccess({ subscription: subscription('ACTIVE', 'not-a-date'), now }),
    ).toMatchObject({ mode: 'BLOCKED', reason: 'PAID_PERIOD_INVALID' })
  })

  it('grants trial FULL access only on the half-open TrialGrant interval', () => {
    expect(
      resolveEffectiveAccess({
        trialGrant: trial('2026-10-19T12:00:00.000Z', now.toISOString()),
        now,
      }),
    ).toEqual({
      mode: 'FULL',
      reason: 'TRIAL_ACTIVE',
      source: 'TRIAL_GRANT',
      effectiveUntil: '2026-10-19T12:00:00.000Z',
      subscriptionStatus: null,
    })

    expect(
      resolveEffectiveAccess({
        trialGrant: trial('2026-10-19T12:00:00.000Z', '2026-10-12T12:00:00.001Z'),
        now,
      }),
    ).toEqual({
      mode: 'BLOCKED',
      reason: 'TRIAL_NOT_STARTED',
      source: 'TRIAL_GRANT',
      effectiveUntil: null,
      subscriptionStatus: null,
    })

    expect(resolveEffectiveAccess({ trialGrant: trial(now.toISOString()), now })).toMatchObject({
      mode: 'BLOCKED',
      reason: 'TRIAL_EXPIRED',
      source: 'TRIAL_GRANT',
    })
  })

  it('uses live trial authority for terminal or NONE subscription states', () => {
    for (const status of ['NONE', 'CANCELED', 'EXPIRED'] as const) {
      expect(
        resolveEffectiveAccess({
          subscription: subscription(status, null),
          trialGrant: trial('2026-10-13T12:00:00.000Z'),
          now,
        }),
      ).toMatchObject({ mode: 'FULL', reason: 'TRIAL_ACTIVE', subscriptionStatus: status })
    }
  })

  it('blocks when there is no current paid or trial authority', () => {
    expect(resolveEffectiveAccess({ now })).toEqual({
      mode: 'BLOCKED',
      reason: 'NO_ACCESS_AUTHORITY',
      source: 'NONE',
      effectiveUntil: null,
      subscriptionStatus: null,
    })
  })

  it('requires immutable trial evidence for TRIALING instead of trusting subscription timestamps', () => {
    expect(
      resolveEffectiveAccess({ subscription: subscription('TRIALING', null), now }),
    ).toMatchObject({
      mode: 'BLOCKED',
      reason: 'TRIAL_AUTHORITY_MISSING',
      source: 'NONE',
      subscriptionStatus: 'TRIALING',
    })
  })

  it('fails closed explicitly while PAST_DUE and GRACE_PERIOD policy is unresolved', () => {
    for (const status of ['PAST_DUE', 'GRACE_PERIOD'] as const) {
      expect(
        resolveEffectiveAccess({
          subscription: subscription(status, '2026-11-01T00:00:00.000Z'),
          trialGrant: trial('2026-11-01T00:00:00.000Z'),
          now,
        }),
      ).toEqual({
        mode: 'BLOCKED',
        reason: 'POLICY_UNRESOLVED',
        source: 'PAID_SUBSCRIPTION',
        effectiveUntil: null,
        subscriptionStatus: status,
      })
    }
  })

  it('fails closed on malformed or inverted TrialGrant boundaries', () => {
    expect(resolveEffectiveAccess({ trialGrant: trial('invalid'), now })).toEqual({
      mode: 'BLOCKED',
      reason: 'TRIAL_GRANT_INVALID',
      source: 'TRIAL_GRANT',
      effectiveUntil: null,
      subscriptionStatus: null,
    })

    expect(
      resolveEffectiveAccess({ trialGrant: trial('2026-10-19T12:00:00.000Z', 'invalid'), now }),
    ).toMatchObject({ mode: 'BLOCKED', reason: 'TRIAL_GRANT_INVALID' })

    expect(
      resolveEffectiveAccess({
        trialGrant: trial('2026-10-12T12:00:00.000Z', '2026-10-13T12:00:00.000Z'),
        now,
      }),
    ).toMatchObject({ mode: 'BLOCKED', reason: 'TRIAL_GRANT_INVALID' })
  })
  it('grants trial access at the start boundary but never before it', () => {
    const grant = { ...trial('2026-10-19T12:00:00.000Z'), grantedAt: now.toISOString() }
    expect(
      resolveEffectiveAccess({ trialGrant: grant, now: new Date(now.getTime() - 1) }),
    ).toMatchObject({ mode: 'BLOCKED', reason: 'TRIAL_NOT_STARTED' })
    expect(resolveEffectiveAccess({ trialGrant: grant, now })).toMatchObject({
      mode: 'FULL',
      reason: 'TRIAL_ACTIVE',
    })
  })

  it('rejects malformed, empty and reversed trial intervals', () => {
    for (const grantedAt of ['invalid', '2026-10-19T12:00:00.000Z', '2026-10-20T12:00:00.000Z']) {
      expect(
        resolveEffectiveAccess({
          trialGrant: { ...trial('2026-10-19T12:00:00.000Z'), grantedAt },
          now,
        }),
      ).toMatchObject({ mode: 'BLOCKED', reason: 'TRIAL_GRANT_INVALID' })
    }
  })

  it('never uses a future trial as fallback for missing, invalid or expired paid authority', () => {
    const grant = {
      ...trial('2026-10-19T12:00:00.000Z'),
      grantedAt: '2026-10-13T12:00:00.000Z',
    }
    for (const periodEnd of [null, 'invalid', now.toISOString()]) {
      expect(
        resolveEffectiveAccess({
          subscription: subscription('ACTIVE', periodEnd),
          trialGrant: grant,
          now,
        }),
      ).toMatchObject({ mode: 'BLOCKED', source: 'PAID_SUBSCRIPTION' })
    }
  })

  it('never grants trial access when the server clock is invalid', () => {
    expect(
      resolveEffectiveAccess({
        trialGrant: trial('2026-10-19T12:00:00.000Z'),
        now: new Date('invalid'),
      }),
    ).toMatchObject({ mode: 'BLOCKED', reason: 'TRIAL_GRANT_INVALID' })
  })
})
