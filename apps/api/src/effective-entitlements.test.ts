import { AuthError, type AuthService } from '@aera/auth'
import {
  MVP_ENTITLEMENTS,
  type BillingReader,
  type OnboardingReader,
  type SubscriptionAccessState,
  type TrialGrant,
  type Workspace,
} from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it } from 'vitest'
import { createApp } from './app'
import { registerEffectiveEntitlementRoutes } from './effective-entitlements'

const NOW = '2026-10-12T12:00:00.000Z'
const USER_ID = 'user_entitlements'
const ACCESS_TOKEN = 'entitlements-access'

function workspace(id: string, status: Workspace['status'] = 'active'): Workspace {
  return {
    id,
    name: id,
    status,
    baseCurrency: 'RUB',
    timezone: 'Europe/Amsterdam',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
}

function authService(userId = USER_ID): AuthService {
  return {
    registrationOpen: false,
    resolveAccess: async (token: string | undefined) => {
      if (token !== ACCESS_TOKEN) throw new AuthError('UNAUTHENTICATED')
      return { userId, sessionId: 'session_entitlements' }
    },
    store: {
      getUser: async (id: string) =>
        id === userId
          ? {
              id,
              email: 'entitlements@example.com',
              displayName: 'Entitlements User',
              status: 'ACTIVE',
              emailVerifiedAt: NOW,
              createdAt: NOW,
              updatedAt: NOW,
            }
          : undefined,
    },
  } as unknown as AuthService
}

class BillingReaderSpy implements BillingReader {
  readonly calls: string[] = []

  constructor(private readonly states = new Map<string, SubscriptionAccessState>()) {}

  async getSubscriptionAccess(workspaceId: string): Promise<SubscriptionAccessState | undefined> {
    this.calls.push(workspaceId)
    return this.states.get(workspaceId)
  }
}

class OnboardingReaderSpy implements OnboardingReader {
  readonly workspaceGrantCalls: string[] = []

  constructor(private readonly grants = new Map<string, TrialGrant>()) {}

  async getWorkspaceOnboarding() {
    return undefined
  }

  async getTrialGrantForWorkspace(workspaceId: string): Promise<TrialGrant | undefined> {
    this.workspaceGrantCalls.push(workspaceId)
    return this.grants.get(workspaceId)
  }

  async getTrialGrantForGrantee() {
    return undefined
  }
}

function routeApp(
  store: MemoryTenantStore,
  billing?: BillingReader,
  onboarding?: OnboardingReader,
  userId = USER_ID,
) {
  const auth = authService(userId)
  const runtime = { store } as unknown as IntegrationRuntime
  const app = createApp({
    runtime,
    auth,
    trackingSites: new Map(),
    corsOrigins: [],
    now: () => new Date(NOW),
  })
  registerEffectiveEntitlementRoutes(app, {
    auth,
    store,
    ...(billing ? { billing } : {}),
    ...(onboarding ? { onboarding } : {}),
    now: () => new Date(NOW),
  })
  return app
}

const request = (app: ReturnType<typeof createApp>, workspaceId: string, authorized = true) =>
  app.request(`http://aera.test/v1/workspaces/${workspaceId}/entitlements`, {
    headers: authorized ? { authorization: `Bearer ${ACCESS_TOKEN}` } : {},
  })

async function activeMembership(store: MemoryTenantStore, workspaceId: string, userId = USER_ID) {
  await store.addMembership({
    workspaceId,
    userId,
    role: 'member',
    status: 'active',
    joinedAt: NOW,
  })
}

function trial(workspaceId: string, expiresAt = '2026-10-19T12:00:00.000Z'): TrialGrant {
  return {
    id: `trial_${workspaceId}`,
    workspaceId,
    granteeUserId: USER_ID,
    trigger: 'FIRST_INTEGRATION_ACTIVATED',
    sourceConnectionId: `connection_${workspaceId}`,
    sourceSyncJobId: `job_${workspaceId}`,
    grantedAt: '2026-10-12T11:00:00.000Z',
    expiresAt,
  }
}

describe('effective entitlements route', () => {
  it('returns 401 before reading billing or trial authority when unauthenticated', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_unauthenticated'))
    await activeMembership(store, 'ws_unauthenticated')
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy()

    const response = await request(
      routeApp(store, billing, onboarding),
      'ws_unauthenticated',
      false,
    )

    expect(response.status).toBe(401)
    expect(billing.calls).toEqual([])
    expect(onboarding.workspaceGrantCalls).toEqual([])
  })

  it('returns 404 before reading commercial authority for foreign or inactive membership', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_foreign'))
    await store.createWorkspace(workspace('ws_inactive_member'))
    await store.addMembership({
      workspaceId: 'ws_inactive_member',
      userId: USER_ID,
      role: 'owner',
      status: 'suspended',
      joinedAt: NOW,
    })
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy()
    const app = routeApp(store, billing, onboarding)

    expect((await request(app, 'ws_foreign')).status).toBe(404)
    expect((await request(app, 'ws_inactive_member')).status).toBe(404)
    expect(billing.calls).toEqual([])
    expect(onboarding.workspaceGrantCalls).toEqual([])
  })

  it('returns 404 before reading commercial authority for suspended or deleted workspace', async () => {
    for (const status of ['suspended', 'deleted'] as const) {
      const workspaceId = `ws_${status}`
      const store = new MemoryTenantStore()
      await store.createWorkspace(workspace(workspaceId, status))
      await activeMembership(store, workspaceId)
      const billing = new BillingReaderSpy()
      const onboarding = new OnboardingReaderSpy()

      const response = await request(routeApp(store, billing, onboarding), workspaceId)

      expect(response.status).toBe(404)
      expect(billing.calls).toEqual([])
      expect(onboarding.workspaceGrantCalls).toEqual([])
    }
  })

  it('returns the paid FULL snapshot and never serializes provider/payment fields', async () => {
    const workspaceId = 'ws_paid'
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace(workspaceId))
    await activeMembership(store, workspaceId)
    const paidState = {
      workspaceId,
      status: 'ACTIVE',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
      providerCustomerId: 'provider_customer_must_not_leak',
      paymentId: 'payment_must_not_leak',
    } as SubscriptionAccessState & { providerCustomerId: string; paymentId: string }
    const billing = new BillingReaderSpy(new Map([[workspaceId, paidState]]))
    const onboarding = new OnboardingReaderSpy()

    const response = await request(routeApp(store, billing, onboarding), workspaceId)
    const body = (await response.json()) as {
      workspaceId: string
      effectiveAccess: Record<string, unknown>
    }

    expect(response.status).toBe(200)
    expect(body).toEqual({
      workspaceId,
      effectiveAccess: {
        mode: 'FULL',
        reason: 'PAID_PERIOD_ACTIVE',
        source: 'PAID_SUBSCRIPTION',
        effectiveUntil: '2026-11-01T00:00:00.000Z',
        subscriptionStatus: 'ACTIVE',
      },
      frozen: false,
    })
    expect(Object.keys(body.effectiveAccess).sort()).toEqual([
      'effectiveUntil',
      'mode',
      'reason',
      'source',
      'subscriptionStatus',
    ])
    expect(JSON.stringify(body)).not.toContain('provider_customer_must_not_leak')
    expect(JSON.stringify(body)).not.toContain('payment_must_not_leak')
  })

  it('returns FULL from immutable TrialGrant when there is no paid subscription', async () => {
    const workspaceId = 'ws_trial'
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace(workspaceId))
    await activeMembership(store, workspaceId)
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy(new Map([[workspaceId, trial(workspaceId)]]))

    const response = await request(routeApp(store, billing, onboarding), workspaceId)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      workspaceId,
      effectiveAccess: {
        mode: 'FULL',
        reason: 'TRIAL_ACTIVE',
        source: 'TRIAL_GRANT',
        effectiveUntil: '2026-10-19T12:00:00.000Z',
        subscriptionStatus: null,
      },
      frozen: false,
    })
  })

  it('returns a server-owned BLOCKED snapshot when no current authority exists', async () => {
    const workspaceId = 'ws_blocked'
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace(workspaceId))
    await activeMembership(store, workspaceId)

    const response = await request(
      routeApp(store, new BillingReaderSpy(), new OnboardingReaderSpy()),
      workspaceId,
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      workspaceId,
      effectiveAccess: {
        mode: 'BLOCKED',
        reason: 'NO_ACCESS_AUTHORITY',
        source: 'NONE',
        effectiveUntil: null,
        subscriptionStatus: null,
      },
      frozen: false,
    })
  })

  it('fails closed with 503 after workspace authority when access readers are not composed', async () => {
    const workspaceId = 'ws_unavailable'
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace(workspaceId))
    await activeMembership(store, workspaceId)

    const response = await request(routeApp(store), workspaceId)

    expect(response.status).toBe(503)
    expect((await response.json()).error.code).toBe('ENTITLEMENTS_UNAVAILABLE')
  })
})
