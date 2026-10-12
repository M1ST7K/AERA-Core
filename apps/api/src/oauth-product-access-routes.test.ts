import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import type { AuthSessionDto } from '@aera/contracts'
import {
  type BillingReader,
  type OnboardingReader,
  type SubscriptionAccessState,
  type WorkspaceOnboarding,
} from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { signOAuthState, type OAuthRuntimeConfig } from './oauth'

const NOW = '2026-10-12T12:00:00.000Z'
const SECRET = 'stage3b2-oauth-state-secret'.repeat(2)
const OAUTH: OAuthRuntimeConfig = {
  stateSecret: SECRET,
  clients: {
    'yandex-direct': {
      clientId: 'stage3b2-client',
      clientSecret: 'stage3b2-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/yandex-direct',
      tokenUrl: 'https://oauth.yandex.ru/token',
      tokenRequest: 'form',
    },
  },
}

const activated: WorkspaceOnboarding = {
  workspaceId: DEMO_WORKSPACE_ID,
  granteeUserId: DEMO_USER_ID,
  stage: 'activated',
  firstBusinessConnectionId: 'conn_stage3b2_business',
  activatedConnectionId: 'conn_stage3b2_business',
  activatedSyncJobId: 'job_stage3b2_activation',
  firstIntegrationActivatedAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
}

class MutableBillingReader implements BillingReader {
  readonly calls: string[] = []
  state: SubscriptionAccessState | undefined

  async getSubscriptionAccess(workspaceId: string): Promise<SubscriptionAccessState | undefined> {
    this.calls.push(workspaceId)
    return this.state?.workspaceId === workspaceId ? this.state : undefined
  }
}

class ActivatedOnboardingReader implements OnboardingReader {
  readonly workspaceCalls: string[] = []
  readonly workspaceGrantCalls: string[] = []

  async getWorkspaceOnboarding(workspaceId: string): Promise<WorkspaceOnboarding | undefined> {
    this.workspaceCalls.push(workspaceId)
    return workspaceId === DEMO_WORKSPACE_ID ? activated : undefined
  }

  async getTrialGrantForWorkspace(workspaceId: string) {
    this.workspaceGrantCalls.push(workspaceId)
    return undefined
  }

  async getTrialGrantForGrantee() {
    return undefined
  }
}

async function demoToken(app: Awaited<ReturnType<typeof bootstrapDemoApi>>['app']) {
  const response = await app.request('/v1/auth/demo-session', { method: 'POST' })
  return ((await response.json()) as AuthSessionDto).accessToken
}

function signedState(workspaceId: string, nonce: string) {
  return signOAuthState(
    {
      v: 1,
      p: 'yandex-direct',
      w: workspaceId,
      u: DEMO_USER_ID,
      n: nonce,
      exp: new Date(NOW).getTime() + 10 * 60_000,
    },
    SECRET,
  )
}

function complete(app: Awaited<ReturnType<typeof bootstrapDemoApi>>['app'], token: string, workspaceId: string, nonce: string) {
  return app.request('/v1/sources/oauth/yandex-direct/complete', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      code: 'stage3b2-code',
      state: signedState(workspaceId, nonce),
      nonce,
    }),
  })
}

describe('Stage 3B2 OAuth completion product-access ordering', () => {
  it('blocks before nonce consumption/provider exchange, then consumes only after commercial write passes', async () => {
    const billing = new MutableBillingReader()
    const onboarding = new ActivatedOnboardingReader()
    const providerCalls: SafeRequest[] = []
    const restTransport = async (request: SafeRequest): Promise<JsonResponse> => {
      providerCalls.push(request)
      return { status: 500, headers: {}, body: { error: 'synthetic' }, bytes: 0, durationMs: 1 }
    }
    const ctx = await bootstrapDemoApi({
      now: () => new Date(NOW),
      billingReader: billing,
      onboardingReader: onboarding,
      oauth: OAUTH,
      restTransport,
    })
    const token = await demoToken(ctx.app)
    const nonce = 'stage3b2-nonce'

    const blocked = await complete(ctx.app, token, DEMO_WORKSPACE_ID, nonce)
    expect(blocked.status).toBe(403)
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe(
      'PRODUCT_ACCESS_BLOCKED',
    )
    expect(providerCalls).toEqual([])

    billing.state = {
      workspaceId: DEMO_WORKSPACE_ID,
      status: 'ACTIVE',
      currentPeriodEnd: '2026-11-12T12:00:00.000Z',
    }
    const reachesProvider = await complete(ctx.app, token, DEMO_WORKSPACE_ID, nonce)
    expect(reachesProvider.status).toBe(502)
    expect(((await reachesProvider.json()) as { error: { code: string } }).error.code).toBe(
      'OAUTH_EXCHANGE_FAILED',
    )
    expect(providerCalls).toHaveLength(1)

    const replay = await complete(ctx.app, token, DEMO_WORKSPACE_ID, nonce)
    expect(replay.status).toBe(400)
    expect(((await replay.json()) as { error: { code: string } }).error.code).toBe(
      'OAUTH_STATE_INVALID',
    )
    expect(providerCalls).toHaveLength(1)
  })

  it('re-checks live tenant membership before commercial or provider authority', async () => {
    const billing = new MutableBillingReader()
    const onboarding = new ActivatedOnboardingReader()
    const providerCalls: SafeRequest[] = []
    const ctx = await bootstrapDemoApi({
      now: () => new Date(NOW),
      billingReader: billing,
      onboardingReader: onboarding,
      oauth: OAUTH,
      restTransport: async (request) => {
        providerCalls.push(request)
        return { status: 500, headers: {}, body: null, bytes: 0, durationMs: 1 }
      },
    })
    const token = await demoToken(ctx.app)
    await ctx.runtime.store.createWorkspace({
      id: 'ws_stage3b2_oauth_foreign',
      name: 'Foreign OAuth workspace',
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

    const response = await complete(ctx.app, token, 'ws_stage3b2_oauth_foreign', 'foreign-nonce')

    expect(response.status).toBe(404)
    expect(billing.calls).toEqual([])
    expect(onboarding.workspaceCalls).toEqual([])
    expect(providerCalls).toEqual([])
  })
})
