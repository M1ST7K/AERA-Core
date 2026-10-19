import { AuthError, type AuthService } from '@aera/auth'
import {
  MVP_ENTITLEMENTS,
  type BillingReader,
  type SubscriptionAccessState,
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

function routeApp(store: MemoryTenantStore, billing?: BillingReader, userId = USER_ID) {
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

describe('effective entitlements route', () => {
  it('returns 401 before reading billing authority when unauthenticated', async () => {
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace('ws_unauthenticated'))
    await activeMembership(store, 'ws_unauthenticated')
    const billing = new BillingReaderSpy()

    const response = await request(routeApp(store, billing), 'ws_unauthenticated', false)

    expect(response.status).toBe(401)
    expect(billing.calls).toEqual([])
  })

  it('returns 404 before reading commercial authority for foreign/inactive membership', async () => {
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
    const app = routeApp(store, billing)

    expect((await request(app, 'ws_foreign')).status).toBe(404)
    expect((await request(app, 'ws_inactive_member')).status).toBe(404)
    expect(billing.calls).toEqual([])
  })

  it('returns 404 before reading commercial authority for suspended/deleted workspace', async () => {
    for (const status of ['suspended', 'deleted'] as const) {
      const workspaceId = `ws_${status}`
      const store = new MemoryTenantStore()
      await store.createWorkspace(workspace(workspaceId, status))
      await activeMembership(store, workspaceId)
      const billing = new BillingReaderSpy()

      expect((await request(routeApp(store, billing), workspaceId)).status).toBe(404)
      expect(billing.calls).toEqual([])
    }
  })

  it('returns the paid FULL snapshot without provider/payment fields', async () => {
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

    const response = await request(routeApp(store, billing), workspaceId)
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
      productAccess: 'PAID',
    })
    expect(JSON.stringify(body)).not.toContain('provider_customer_must_not_leak')
    expect(JSON.stringify(body)).not.toContain('payment_must_not_leak')
  })

  it('returns no-card FREE_ACCESS when there is no paid subscription', async () => {
    const workspaceId = 'ws_free'
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace(workspaceId))
    await activeMembership(store, workspaceId)

    const response = await request(routeApp(store, new BillingReaderSpy()), workspaceId)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      workspaceId,
      effectiveAccess: {
        mode: 'FULL',
        reason: 'FREE_ACCESS',
        source: 'FREE_ACCESS',
        effectiveUntil: null,
        subscriptionStatus: null,
      },
      frozen: false,
      productAccess: 'SETUP',
    })
  })

  it('falls back to FREE_ACCESS when a paid subscription is no longer active', async () => {
    const workspaceId = 'ws_lapsed'
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace(workspaceId))
    await activeMembership(store, workspaceId)
    const billing = new BillingReaderSpy(
      new Map([[workspaceId, { workspaceId, status: 'EXPIRED', currentPeriodEnd: null }]]),
    )

    const response = await request(routeApp(store, billing), workspaceId)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      workspaceId,
      effectiveAccess: {
        mode: 'FULL',
        reason: 'FREE_ACCESS',
        source: 'FREE_ACCESS',
        effectiveUntil: null,
        subscriptionStatus: 'EXPIRED',
      },
      frozen: false,
      productAccess: 'SETUP',
    })
  })

  it('fails closed with 503 after workspace authority when billing reader is not composed', async () => {
    const workspaceId = 'ws_unavailable'
    const store = new MemoryTenantStore()
    await store.createWorkspace(workspace(workspaceId))
    await activeMembership(store, workspaceId)

    const response = await request(routeApp(store), workspaceId)

    expect(response.status).toBe(503)
    expect((await response.json()).error.code).toBe('ENTITLEMENTS_UNAVAILABLE')
  })
})
