import type { AuthSessionDto } from '@aera/contracts'
import {
  type BillingReader,
  type OnboardingReader,
  type SubscriptionAccessState,
  type TrialGrant,
} from '@aera/domain'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { createApp } from './app'
import { bootstrapDemoApi } from './bootstrap'

const NOW = '2026-10-12T12:00:00.000Z'
const ANALYTICS_PATHS = [
  'dashboard',
  'funnel',
  'sources',
  'revenue',
  'insights',
  'data-quality',
] as const

class BillingReaderSpy implements BillingReader {
  readonly calls: string[] = []

  constructor(private readonly states = new Map<string, SubscriptionAccessState>()) {}

  async getSubscriptionAccess(workspaceId: string): Promise<SubscriptionAccessState | undefined> {
    this.calls.push(workspaceId)
    return this.states.get(workspaceId)
  }
}

class OnboardingReaderSpy implements OnboardingReader {
  readonly workspaceCalls: string[] = []
  readonly workspaceGrantCalls: string[] = []
  readonly granteeGrantCalls: string[] = []

  constructor(private readonly grants = new Map<string, TrialGrant>()) {}

  async getWorkspaceOnboarding(workspaceId: string) {
    this.workspaceCalls.push(workspaceId)
    return undefined
  }

  async getTrialGrantForWorkspace(workspaceId: string): Promise<TrialGrant | undefined> {
    this.workspaceGrantCalls.push(workspaceId)
    return this.grants.get(workspaceId)
  }

  async getTrialGrantForGrantee(granteeUserId: string) {
    this.granteeGrantCalls.push(granteeUserId)
    return undefined
  }
}

async function demoContext(billing: BillingReader, onboarding: OnboardingReader) {
  const ctx = await bootstrapDemoApi({
    now: () => new Date(NOW),
    billingReader: billing,
    onboardingReader: onboarding,
  })
  const sessionResponse = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  const session = (await sessionResponse.json()) as AuthSessionDto
  return { ctx, token: session.accessToken }
}

const request = (app: ReturnType<typeof createApp>, token: string, path: string) =>
  app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/${path}`, {
    headers: { authorization: `Bearer ${token}` },
  })

describe('Stage 3B1 analytics product-access wiring', () => {
  it('allows all six analytics reads under an active paid period', async () => {
    const billing = new BillingReaderSpy(
      new Map([
        [
          DEMO_WORKSPACE_ID,
          {
            workspaceId: DEMO_WORKSPACE_ID,
            status: 'ACTIVE',
            currentPeriodEnd: '2026-11-12T12:00:00.000Z',
          },
        ],
      ]),
    )
    const onboarding = new OnboardingReaderSpy()
    const { ctx, token } = await demoContext(billing, onboarding)

    for (const path of ANALYTICS_PATHS) {
      const response = await request(ctx.app, token, path)
      expect(response.status, path).toBe(200)
    }

    expect(billing.calls).toEqual(ANALYTICS_PATHS.map(() => DEMO_WORKSPACE_ID))
    expect(onboarding.workspaceGrantCalls).toEqual(
      ANALYTICS_PATHS.map(() => DEMO_WORKSPACE_ID),
    )
  })

  it('blocks all six analytics reads when no paid or trial authority exists', async () => {
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy()
    const { ctx, token } = await demoContext(billing, onboarding)

    for (const path of ANALYTICS_PATHS) {
      const response = await request(ctx.app, token, path)
      expect(response.status, path).toBe(403)
      const body = (await response.json()) as {
        error: { code: string; fields?: Record<string, string> }
      }
      expect(body.error.code, path).toBe('PRODUCT_ACCESS_BLOCKED')
      expect(body.error.fields, path).toMatchObject({
        mode: 'BLOCKED',
        reason: 'NO_ACCESS_AUTHORITY',
        source: 'NONE',
      })
    }

    expect(billing.calls).toEqual(ANALYTICS_PATHS.map(() => DEMO_WORKSPACE_ID))
    expect(onboarding.workspaceGrantCalls).toEqual(
      ANALYTICS_PATHS.map(() => DEMO_WORKSPACE_ID),
    )
  })

  it('keeps unresolved delinquency policy fail-closed at the route boundary', async () => {
    const billing = new BillingReaderSpy(
      new Map([
        [
          DEMO_WORKSPACE_ID,
          {
            workspaceId: DEMO_WORKSPACE_ID,
            status: 'PAST_DUE',
            currentPeriodEnd: '2026-11-12T12:00:00.000Z',
          },
        ],
      ]),
    )
    const onboarding = new OnboardingReaderSpy()
    const { ctx, token } = await demoContext(billing, onboarding)

    const response = await request(ctx.app, token, 'dashboard')
    const body = (await response.json()) as {
      error: { code: string; fields?: Record<string, string> }
    }

    expect(response.status).toBe(403)
    expect(body.error.code).toBe('PRODUCT_ACCESS_BLOCKED')
    expect(body.error.fields).toMatchObject({
      mode: 'BLOCKED',
      reason: 'POLICY_UNRESOLVED',
      source: 'PAID_SUBSCRIPTION',
      subscriptionStatus: 'PAST_DUE',
    })
  })

  it('resolves tenant authority before touching billing or TrialGrant state', async () => {
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy()
    const { ctx, token } = await demoContext(billing, onboarding)
    await ctx.runtime.store.createWorkspace({
      id: 'ws_stage3b_foreign',
      name: 'Foreign workspace',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: {
        maxBusinessConnections: 1,
        historyDays: 365,
        syncIntervalMinutes: 5,
        features: [],
      },
      expectedBusinessSources: 1,
    })

    const response = await ctx.app.request('/v1/workspaces/ws_stage3b_foreign/dashboard', {
      headers: { authorization: `Bearer ${token}` },
    })

    expect(response.status).toBe(404)
    expect(billing.calls).toEqual([])
    expect(onboarding.workspaceGrantCalls).toEqual([])
  })

  it('fails closed when readers are missing but leaves recovery and metadata routes unguarded', async () => {
    const blockedBilling = new BillingReaderSpy()
    const blockedOnboarding = new OnboardingReaderSpy()
    const { ctx, token } = await demoContext(blockedBilling, blockedOnboarding)

    const appWithoutCommercialReaders = createApp({
      runtime: ctx.runtime,
      auth: ctx.auth,
      now: () => new Date(NOW),
      trackingSites: new Map(),
      corsOrigins: [],
    })
    const missing = await request(appWithoutCommercialReaders, token, 'dashboard')
    expect(missing.status).toBe(503)
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe(
      'ENTITLEMENTS_UNAVAILABLE',
    )

    const bootstrap = await ctx.app.request(
      `/v1/bootstrap?workspaceId=${encodeURIComponent(DEMO_WORKSPACE_ID)}`,
      { headers: { authorization: `Bearer ${token}` } },
    )
    const dashboardLayout = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/dashboard-layouts/overview`,
      { headers: { authorization: `Bearer ${token}` } },
    )
    const connections = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/connections`, {
      headers: { authorization: `Bearer ${token}` },
    })

    expect(bootstrap.status).toBe(200)
    expect(dashboardLayout.status).toBe(200)
    expect(connections.status).toBe(200)
    expect(blockedBilling.calls).toEqual([])
  })
})
