import type {
  EffectiveAccessSnapshot,
  OnboardingReader,
  SubscriptionAccessState,
  TrialGrant,
  WorkspaceOnboarding,
} from '@aera/domain'
import type { BillingReader } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { HttpError } from './http'
import {
  assertProductAccess,
  requireIntegrationProductAccess,
  requireProductAccess,
  resolveWorkspaceProductAccess,
} from './product-access'

const NOW = new Date('2026-10-12T12:00:00.000Z')
const WORKSPACE_ID = 'ws_product_access'

function snapshot(mode: EffectiveAccessSnapshot['mode']): EffectiveAccessSnapshot {
  return {
    mode,
    reason: mode === 'FULL' ? 'PAID_PERIOD_ACTIVE' : 'POLICY_UNRESOLVED',
    source: 'PAID_SUBSCRIPTION',
    effectiveUntil: mode === 'FULL' ? '2026-11-01T00:00:00.000Z' : null,
    subscriptionStatus: mode === 'FULL' ? 'ACTIVE' : 'PAST_DUE',
  }
}

function billing(state?: SubscriptionAccessState): BillingReader {
  return {
    getSubscriptionAccess: async (workspaceId) =>
      workspaceId === WORKSPACE_ID ? state : undefined,
  }
}

function workspaceOnboarding(stage: WorkspaceOnboarding['stage']): WorkspaceOnboarding {
  return {
    workspaceId: WORKSPACE_ID,
    granteeUserId: 'user_product_access',
    stage,
    firstBusinessConnectionId: stage === 'workspace_created' ? null : 'connection_product_access',
    activatedConnectionId: stage === 'activated' ? 'connection_product_access' : null,
    activatedSyncJobId: stage === 'activated' ? 'job_product_access' : null,
    firstIntegrationActivatedAt: stage === 'activated' ? NOW.toISOString() : null,
    createdAt: '2026-10-12T10:00:00.000Z',
    updatedAt: NOW.toISOString(),
  }
}

function onboarding(grant?: TrialGrant, state?: WorkspaceOnboarding): OnboardingReader {
  return {
    getWorkspaceOnboarding: async (workspaceId) =>
      workspaceId === WORKSPACE_ID ? state : undefined,
    getTrialGrantForWorkspace: async (workspaceId) =>
      workspaceId === WORKSPACE_ID ? grant : undefined,
    getTrialGrantForGrantee: async () => undefined,
  }
}

describe('product access guard', () => {
  it('allows FULL for product reads and writes', () => {
    expect(() => assertProductAccess(snapshot('FULL'), 'read')).not.toThrow()
    expect(() => assertProductAccess(snapshot('FULL'), 'write')).not.toThrow()
  })

  it('allows the reserved READ_ONLY mode for reads but rejects writes', () => {
    const readOnly = snapshot('READ_ONLY')
    expect(() => assertProductAccess(readOnly, 'read')).not.toThrow()

    try {
      assertProductAccess(readOnly, 'write')
      throw new Error('expected product write to be rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError)
      expect(error).toMatchObject({
        status: 403,
        code: 'PRODUCT_ACCESS_READ_ONLY',
        fields: { mode: 'READ_ONLY', reason: 'POLICY_UNRESOLVED' },
      })
    }
  })

  it('rejects BLOCKED for reads and preserves the server-owned reason', () => {
    try {
      assertProductAccess(snapshot('BLOCKED'), 'read')
      throw new Error('expected blocked product read to be rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError)
      expect(error).toMatchObject({
        status: 403,
        code: 'PRODUCT_ACCESS_BLOCKED',
        fields: {
          mode: 'BLOCKED',
          reason: 'POLICY_UNRESOLVED',
          source: 'PAID_SUBSCRIPTION',
          subscriptionStatus: 'PAST_DUE',
        },
      })
    }
  })

  it('resolves an active paid period and allows the requested read', async () => {
    const state: SubscriptionAccessState = {
      workspaceId: WORKSPACE_ID,
      status: 'ACTIVE',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    }

    await expect(
      requireProductAccess(WORKSPACE_ID, 'read', {
        billing: billing(state),
        onboarding: onboarding(),
        now: () => NOW,
      }),
    ).resolves.toEqual({
      mode: 'FULL',
      reason: 'PAID_PERIOD_ACTIVE',
      source: 'PAID_SUBSCRIPTION',
      effectiveUntil: '2026-11-01T00:00:00.000Z',
      subscriptionStatus: 'ACTIVE',
    })
  })

  it('uses the immutable TrialGrant when paid authority is absent', async () => {
    const grant: TrialGrant = {
      id: 'trial_product_access',
      workspaceId: WORKSPACE_ID,
      granteeUserId: 'user_product_access',
      trigger: 'FIRST_INTEGRATION_ACTIVATED',
      sourceConnectionId: 'connection_product_access',
      sourceSyncJobId: 'job_product_access',
      grantedAt: '2026-10-12T11:00:00.000Z',
      expiresAt: '2026-10-19T12:00:00.000Z',
    }

    await expect(
      resolveWorkspaceProductAccess(WORKSPACE_ID, {
        billing: billing(),
        onboarding: onboarding(grant),
        now: () => NOW,
      }),
    ).resolves.toMatchObject({
      mode: 'FULL',
      reason: 'TRIAL_ACTIVE',
      source: 'TRIAL_GRANT',
    })
  })

  it('keeps PAST_DUE fail-closed as POLICY_UNRESOLVED', async () => {
    const state: SubscriptionAccessState = {
      workspaceId: WORKSPACE_ID,
      status: 'PAST_DUE',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    }

    await expect(
      requireProductAccess(WORKSPACE_ID, 'read', {
        billing: billing(state),
        onboarding: onboarding(),
        now: () => NOW,
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: 'PRODUCT_ACCESS_BLOCKED',
      fields: { reason: 'POLICY_UNRESOLVED', subscriptionStatus: 'PAST_DUE' },
    })
  })

  it('fails closed when the commercial readers are not composed', async () => {
    await expect(
      resolveWorkspaceProductAccess(WORKSPACE_ID, { now: () => NOW }),
    ).rejects.toMatchObject({
      status: 503,
      code: 'ENTITLEMENTS_UNAVAILABLE',
    })
  })

  it('keeps pre-activation integration setup reachable without reading commercial state', async () => {
    for (const stage of ['workspace_created', 'business_connection_connected'] as const) {
      const billingCalls: string[] = []
      const grantCalls: string[] = []
      const stateCalls: string[] = []
      const result = await requireIntegrationProductAccess(WORKSPACE_ID, 'write', {
        billing: {
          getSubscriptionAccess: async (workspaceId) => {
            billingCalls.push(workspaceId)
            return undefined
          },
        },
        onboarding: {
          getWorkspaceOnboarding: async (workspaceId) => {
            stateCalls.push(workspaceId)
            return workspaceOnboarding(stage)
          },
          getTrialGrantForWorkspace: async (workspaceId) => {
            grantCalls.push(workspaceId)
            return undefined
          },
          getTrialGrantForGrantee: async () => undefined,
        },
        now: () => NOW,
      })

      expect(result, stage).toBeNull()
      expect(stateCalls, stage).toEqual([WORKSPACE_ID])
      expect(billingCalls, stage).toEqual([])
      expect(grantCalls, stage).toEqual([])
    }
  })

  it('enforces commercial authority for activated integration reads', async () => {
    await expect(
      requireIntegrationProductAccess(WORKSPACE_ID, 'read', {
        billing: billing(),
        onboarding: onboarding(undefined, workspaceOnboarding('activated')),
        now: () => NOW,
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: 'PRODUCT_ACCESS_BLOCKED',
      fields: { reason: 'NO_ACCESS_AUTHORITY' },
    })
  })

  it('allows activated integration writes under an active paid period', async () => {
    const paid: SubscriptionAccessState = {
      workspaceId: WORKSPACE_ID,
      status: 'ACTIVE',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    }

    await expect(
      requireIntegrationProductAccess(WORKSPACE_ID, 'write', {
        billing: billing(paid),
        onboarding: onboarding(undefined, workspaceOnboarding('activated')),
        now: () => NOW,
      }),
    ).resolves.toMatchObject({ mode: 'FULL', source: 'PAID_SUBSCRIPTION' })
  })

  it('fails closed when integration onboarding state is unavailable', async () => {
    await expect(
      requireIntegrationProductAccess(WORKSPACE_ID, 'read', {
        billing: billing(),
        onboarding: onboarding(),
        now: () => NOW,
      }),
    ).rejects.toMatchObject({
      status: 503,
      code: 'ENTITLEMENTS_UNAVAILABLE',
    })
  })

  it('fails closed after activation when billing authority is unavailable', async () => {
    await expect(
      requireIntegrationProductAccess(WORKSPACE_ID, 'write', {
        onboarding: onboarding(undefined, workspaceOnboarding('activated')),
        now: () => NOW,
      }),
    ).rejects.toMatchObject({
      status: 503,
      code: 'ENTITLEMENTS_UNAVAILABLE',
    })
  })
})
