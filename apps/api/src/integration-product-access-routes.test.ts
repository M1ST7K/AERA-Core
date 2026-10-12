import type { AuthSessionDto } from '@aera/contracts'
import {
  type BillingReader,
  type OnboardingReader,
  type SubscriptionAccessState,
  type WorkspaceOnboarding,
} from '@aera/domain'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { createApp } from './app'
import { bootstrapDemoApi } from './bootstrap'

const NOW = '2026-10-12T12:00:00.000Z'

function onboardingState(stage: WorkspaceOnboarding['stage']): WorkspaceOnboarding {
  return {
    workspaceId: DEMO_WORKSPACE_ID,
    granteeUserId: 'user_stage3b2',
    stage,
    firstBusinessConnectionId: stage === 'workspace_created' ? null : DEMO_CONNECTIONS.crm,
    activatedConnectionId: stage === 'activated' ? DEMO_CONNECTIONS.crm : null,
    activatedSyncJobId: stage === 'activated' ? 'job_stage3b2' : null,
    firstIntegrationActivatedAt: stage === 'activated' ? NOW : null,
    createdAt: NOW,
    updatedAt: NOW,
  }
}

class BillingReaderSpy implements BillingReader {
  readonly calls: string[] = []

  constructor(private readonly state?: SubscriptionAccessState) {}

  async getSubscriptionAccess(workspaceId: string): Promise<SubscriptionAccessState | undefined> {
    this.calls.push(workspaceId)
    return this.state?.workspaceId === workspaceId ? this.state : undefined
  }
}

class OnboardingReaderSpy implements OnboardingReader {
  readonly workspaceCalls: string[] = []
  readonly workspaceGrantCalls: string[] = []
  readonly granteeGrantCalls: string[] = []

  constructor(private readonly state?: WorkspaceOnboarding) {}

  async getWorkspaceOnboarding(workspaceId: string): Promise<WorkspaceOnboarding | undefined> {
    this.workspaceCalls.push(workspaceId)
    return this.state?.workspaceId === workspaceId ? this.state : undefined
  }

  async getTrialGrantForWorkspace(workspaceId: string) {
    this.workspaceGrantCalls.push(workspaceId)
    return undefined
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

const headers = (token: string) => ({ authorization: `Bearer ${token}` })

describe('Stage 3B2 integration product-access wiring', () => {
  it('keeps connection reads and manual sync reachable before activation without commercial reads', async () => {
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy(onboardingState('workspace_created'))
    const { ctx, token } = await demoContext(billing, onboarding)

    const connections = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/connections`, {
      headers: headers(token),
    })
    const sync = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/connections/${DEMO_CONNECTIONS.crm}/sync`,
      { method: 'POST', headers: headers(token) },
    )

    expect(connections.status).toBe(200)
    expect(sync.status).toBe(202)
    expect(onboarding.workspaceCalls).toEqual([DEMO_WORKSPACE_ID, DEMO_WORKSPACE_ID])
    expect(billing.calls).toEqual([])
    expect(onboarding.workspaceGrantCalls).toEqual([])
    await ctx.syncIdle()
  })

  it('enforces paid read and write authority after activation', async () => {
    const billing = new BillingReaderSpy({
      workspaceId: DEMO_WORKSPACE_ID,
      status: 'ACTIVE',
      currentPeriodEnd: '2026-11-12T12:00:00.000Z',
    })
    const onboarding = new OnboardingReaderSpy(onboardingState('activated'))
    const { ctx, token } = await demoContext(billing, onboarding)

    const connections = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/connections`, {
      headers: headers(token),
    })
    const sync = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/connections/${DEMO_CONNECTIONS.crm}/sync`,
      { method: 'POST', headers: headers(token) },
    )

    expect(connections.status).toBe(200)
    expect(sync.status).toBe(202)
    expect(billing.calls).toEqual([DEMO_WORKSPACE_ID, DEMO_WORKSPACE_ID])
    expect(onboarding.workspaceGrantCalls).toEqual([DEMO_WORKSPACE_ID, DEMO_WORKSPACE_ID])
    await ctx.syncIdle()
  })

  it('blocks activated connection reads and writes when commercial authority is absent', async () => {
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy(onboardingState('activated'))
    const { ctx, token } = await demoContext(billing, onboarding)

    const connections = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/connections`, {
      headers: headers(token),
    })
    const sync = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/connections/${DEMO_CONNECTIONS.crm}/sync`,
      { method: 'POST', headers: headers(token) },
    )

    for (const response of [connections, sync]) {
      expect(response.status).toBe(403)
      const body = (await response.json()) as {
        error: { code: string; fields?: Record<string, string> }
      }
      expect(body.error.code).toBe('PRODUCT_ACCESS_BLOCKED')
      expect(body.error.fields).toMatchObject({
        mode: 'BLOCKED',
        reason: 'NO_ACCESS_AUTHORITY',
        source: 'NONE',
      })
    }
    expect(billing.calls).toEqual([DEMO_WORKSPACE_ID, DEMO_WORKSPACE_ID])
  })

  it('fails closed when onboarding authority cannot resolve workspace state', async () => {
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy()
    const { ctx, token } = await demoContext(billing, onboarding)

    const response = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/connections`, {
      headers: headers(token),
    })
    const body = (await response.json()) as { error: { code: string } }

    expect(response.status).toBe(503)
    expect(body.error.code).toBe('ENTITLEMENTS_UNAVAILABLE')
    expect(billing.calls).toEqual([])
  })

  it('resolves tenant authority before onboarding or billing authority', async () => {
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy(onboardingState('activated'))
    const { ctx, token } = await demoContext(billing, onboarding)
    await ctx.runtime.store.createWorkspace({
      id: 'ws_stage3b2_foreign',
      name: 'Foreign integration workspace',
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

    const response = await ctx.app.request('/v1/workspaces/ws_stage3b2_foreign/connections', {
      headers: headers(token),
    })

    expect(response.status).toBe(404)
    expect(onboarding.workspaceCalls).toEqual([])
    expect(billing.calls).toEqual([])
  })

  it('fails closed when commercial readers are not composed', async () => {
    const billing = new BillingReaderSpy()
    const onboarding = new OnboardingReaderSpy(onboardingState('workspace_created'))
    const { ctx, token } = await demoContext(billing, onboarding)
    const appWithoutReaders = createApp({
      runtime: ctx.runtime,
      auth: ctx.auth,
      now: () => new Date(NOW),
      trackingSites: new Map(),
      corsOrigins: [],
    })

    const response = await appWithoutReaders.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/connections`,
      { headers: headers(token) },
    )
    const body = (await response.json()) as { error: { code: string } }

    expect(response.status).toBe(503)
    expect(body.error.code).toBe('ENTITLEMENTS_UNAVAILABLE')
  })
})
