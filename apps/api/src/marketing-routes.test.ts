import type { AuthSessionDto } from '@aera/contracts'
import type { MarketingDto } from '@aera/contracts/marketing'
import {
  type BillingReader,
  type OnboardingReader,
  type SubscriptionAccessState,
  type TrialGrant,
} from '@aera/domain'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const NOW = '2026-10-13T08:30:00.000Z'

type DemoApp = Awaited<ReturnType<typeof bootstrapDemoApi>>['app']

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

  async getWorkspaceOnboarding(_workspaceId: string) {
    return undefined
  }

  async getTrialGrantForWorkspace(workspaceId: string): Promise<TrialGrant | undefined> {
    this.workspaceGrantCalls.push(workspaceId)
    return this.grants.get(workspaceId)
  }

  async getTrialGrantForGrantee(_granteeUserId: string) {
    return undefined
  }
}

function activeBilling(): BillingReaderSpy {
  return new BillingReaderSpy(
    new Map([
      [
        DEMO_WORKSPACE_ID,
        {
          workspaceId: DEMO_WORKSPACE_ID,
          status: 'ACTIVE',
          currentPeriodEnd: '2026-11-13T08:30:00.000Z',
        },
      ],
    ]),
  )
}

async function demoContext(billing: BillingReader, onboarding: OnboardingReader) {
  const ctx = await bootstrapDemoApi({
    now: () => new Date(NOW),
    billingReader: billing,
    onboardingReader: onboarding,
  })
  const response = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  const session = (await response.json()) as AuthSessionDto
  return { ctx, token: session.accessToken }
}

function marketingRequest(app: DemoApp, token?: string, workspaceId = DEMO_WORKSPACE_ID) {
  return app.request(`/v1/workspaces/${workspaceId}/marketing`, {
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  })
}

describe('Marketing evidence projection', () => {
  it('requires an authenticated session', async () => {
    const billing = activeBilling()
    const onboarding = new OnboardingReaderSpy()
    const { ctx } = await demoContext(billing, onboarding)

    const response = await marketingRequest(ctx.app)

    expect(response.status).toBe(401)
  })

  it('resolves tenant authority before touching commercial state', async () => {
    const billing = activeBilling()
    const onboarding = new OnboardingReaderSpy()
    const { ctx, token } = await demoContext(billing, onboarding)
    await ctx.runtime.store.createWorkspace({
      id: 'ws_marketing_foreign',
      name: 'Foreign marketing workspace',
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

    const response = await marketingRequest(ctx.app, token, 'ws_marketing_foreign')

    expect(response.status).toBe(404)
    expect(billing.calls).toEqual([])
    expect(onboarding.workspaceGrantCalls).toEqual([])
  })

  it('fails closed when paid and TrialGrant authority do not grant access', async () => {
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy()
    const { ctx, token } = await demoContext(billing, onboarding)

    const response = await marketingRequest(ctx.app, token)
    const body = (await response.json()) as {
      error: { code: string; fields?: Record<string, string> }
    }

    expect(response.status).toBe(403)
    expect(body.error.code).toBe('PRODUCT_ACCESS_BLOCKED')
    expect(body.error.fields).toMatchObject({
      mode: 'BLOCKED',
      reason: 'NO_ACCESS_AUTHORITY',
      source: 'NONE',
    })
    expect(billing.calls).toEqual([DEMO_WORKSPACE_ID])
    expect(onboarding.workspaceGrantCalls).toEqual([DEMO_WORKSPACE_ID])
  })

  it(
    'returns the typed provider-neutral marketing projection for an authorized workspace',
    async () => {
      const billing = activeBilling()
      const onboarding = new OnboardingReaderSpy()
      const { ctx, token } = await demoContext(billing, onboarding)

      const response = await marketingRequest(ctx.app, token)
      const body = (await response.json()) as MarketingDto

      expect(response.status).toBe(200)
      expect(body.currency).toBe('RUB')
      expect(body.generatedAt).toBe(NOW)
      expect(body.period).toEqual(
        expect.objectContaining({ from: expect.any(String), to: expect.any(String) }),
      )
      expect(body.comparison).toEqual(
        expect.objectContaining({ from: expect.any(String), to: expect.any(String) }),
      )
      expect(body.metrics.map((metric) => metric.key)).toEqual([
        'ad_spend',
        'cost_per_lead',
        'cac',
        'romi',
      ])
      expect(
        body.metrics.every(
          (metric) => 'provenance' in metric && 'calculationVersion' in metric,
        ),
      ).toBe(true)
      expect(Array.isArray(body.campaigns)).toBe(true)
      expect(JSON.stringify(body)).not.toContain('credentials')
      expect(JSON.stringify(body)).not.toContain('rawPayload')
    },
  )
})
