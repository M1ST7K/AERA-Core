import type {
  EffectiveAccessSnapshot,
  OnboardingReader,
  SubscriptionAccessState,
  TrialGrant,
} from '@aera/domain'
import type { BillingReader } from '@aera/domain'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import type { AuthSessionDto } from '@aera/contracts'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { HttpError } from './http'
import {
  assertProductAccess,
  productAccessRequirementForMethod,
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

function onboarding(grant?: TrialGrant): OnboardingReader {
  return {
    getWorkspaceOnboarding: async () => undefined,
    getTrialGrantForWorkspace: async (workspaceId) =>
      workspaceId === WORKSPACE_ID ? grant : undefined,
    getTrialGrantForGrantee: async () => undefined,
  }
}

describe('product access guard', () => {
  it('maps safe HTTP methods to reads and mutations to writes', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get'])
      expect(productAccessRequirementForMethod(method), method).toBe('read')
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
      expect(productAccessRequirementForMethod(method), method).toBe('write')
  })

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
})

const FREEZE_NOW = new Date('2026-10-20T12:00:00.000Z')
let trialEnds = '2026-10-15T00:00:00.000Z'
let paid = false

const grant = (): TrialGrant => ({
  id: 'trial_demo',
  workspaceId: DEMO_WORKSPACE_ID,
  granteeUserId: 'user_demo',
  trigger: 'FIRST_INTEGRATION_ACTIVATED',
  sourceConnectionId: DEMO_CONNECTIONS.crm,
  sourceSyncJobId: 'job_demo',
  grantedAt: '2026-10-08T00:00:00.000Z',
  expiresAt: trialEnds,
})
const freezeOnboarding: OnboardingReader = {
  getWorkspaceOnboarding: async (workspaceId) => ({
    workspaceId,
    granteeUserId: 'user_demo',
    stage: 'activated',
    firstBusinessConnectionId: DEMO_CONNECTIONS.crm,
    activatedConnectionId: DEMO_CONNECTIONS.crm,
    activatedSyncJobId: 'job_demo',
    firstIntegrationActivatedAt: '2026-10-08T00:00:00.000Z',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-08T00:00:00.000Z',
  }),
  getTrialGrantForWorkspace: async () => grant(),
  getTrialGrantForGrantee: async () => grant(),
}
const freezeBilling: BillingReader & { getSubscriptionOverview: () => Promise<null> } = {
  getSubscriptionAccess: async (workspaceId) =>
    paid
      ? { workspaceId, status: 'ACTIVE', currentPeriodEnd: '2026-11-20T00:00:00.000Z' }
      : undefined,
  getSubscriptionOverview: async () => null,
}

let api: Awaited<ReturnType<typeof bootstrapDemoApi>>
let auth: string
const get = (path: string, init: RequestInit = {}) =>
  api.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}${path}`, {
    ...init,
    headers: { authorization: auth, ...(init.headers ?? {}) },
  })

describe('trial freeze', () => {
  beforeEach(async () => {
    trialEnds = '2026-10-15T00:00:00.000Z'
    paid = false
    api = await bootstrapDemoApi({
      now: () => FREEZE_NOW,
      billingReader: freezeBilling,
      onboardingReader: freezeOnboarding,
    })
    const session = (await (
      await api.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    auth = `Bearer ${session.accessToken}`
  })

  it('blocks product data and source changes once the trial ends without payment', async () => {
    for (const path of ['/dashboard', '/revenue', '/insights', '/data-quality', '/connections']) {
      const response = await get(path)
      expect(response.status, path).toBe(403)
      expect((await response.json()).error.code).toBe('PRODUCT_ACCESS_BLOCKED')
    }
    expect(
      (await get(`/connections/${DEMO_CONNECTIONS.crm}/sync`, { method: 'POST' })).status,
    ).toBe(403)
  })

  it('keeps account, billing and source removal open so the customer can pay', async () => {
    expect((await get('/billing/subscription')).status).toBe(200)
    expect((await get('/entitlements')).status).toBe(200)
    expect((await get('/members')).status).toBe(200)
  })

  it('requires an authenticated member before revealing the freeze', async () => {
    const anonymous = await api.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/dashboard`)
    expect(anonymous.status).toBe(401)
  })

  it('opens again during the trial and after payment', async () => {
    trialEnds = '2026-10-25T00:00:00.000Z'
    expect((await get('/dashboard')).status).toBe(200)
    trialEnds = '2026-10-15T00:00:00.000Z'
    paid = true
    expect((await get('/dashboard')).status).toBe(200)
  })

  it('takes no webhook data while frozen', async () => {
    const response = await api.app.request(
      `/v1/webhooks/${DEMO_WORKSPACE_ID}/${DEMO_CONNECTIONS.crm}`,
      { method: 'POST', body: '{}' },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ accepted: 0, duplicates: 0 })
  })
})
