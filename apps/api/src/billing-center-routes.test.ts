import type { AuthSessionDto } from '@aera/contracts'
import type { BillingCenterReadModel } from '@aera/db'
import type { OnboardingReader, TrialGrant, WorkspaceOnboarding } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it, vi } from 'vitest'
import type { BillingCenterReader } from './billing-routes'
import { bootstrapDemoApi } from './bootstrap'

const NOW = new Date('2026-10-13T08:00:00.000Z')
const FUTURE = '2026-11-13T08:00:00.000Z'
const PAST = '2026-10-01T08:00:00.000Z'

function centerModel(
  patch: Partial<BillingCenterReadModel> = {},
): BillingCenterReadModel {
  return {
    workspaceId: DEMO_WORKSPACE_ID,
    subscription: null,
    catalog: {
      plans: [
        {
          code: 'START',
          name: 'Start',
          price: { amountMinor: 299_000, currency: 'RUB', billingPeriod: 'MONTH' },
        },
      ],
      integrationSlotUnitPrice: null,
    },
    openCheckout: null,
    latestPayment: null,
    ...patch,
  }
}

function onboardingReader(trialGrant?: TrialGrant) {
  const workspaceCalls: string[] = []
  const grantCalls: string[] = []
  const reader: OnboardingReader = {
    getWorkspaceOnboarding: async (workspaceId): Promise<WorkspaceOnboarding | undefined> => {
      workspaceCalls.push(workspaceId)
      return {
        workspaceId,
        granteeUserId: DEMO_USER_ID,
        stage: 'activated',
        firstBusinessConnectionId: 'conn_demo_crm',
        activatedConnectionId: 'conn_demo_crm',
        activatedSyncJobId: 'job_demo',
        firstIntegrationActivatedAt: NOW.toISOString(),
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
      }
    },
    getTrialGrantForWorkspace: async (workspaceId) => {
      grantCalls.push(workspaceId)
      return trialGrant?.workspaceId === workspaceId ? trialGrant : undefined
    },
    getTrialGrantForGrantee: async () => trialGrant,
  }
  return { reader, workspaceCalls, grantCalls }
}

async function ownerAuthorization(app: Awaited<ReturnType<typeof bootstrapDemoApi>>['app']) {
  const response = await app.request('/v1/auth/demo-session', { method: 'POST' })
  const session = (await response.json()) as AuthSessionDto
  return `Bearer ${session.accessToken}`
}

async function harness(
  model: BillingCenterReadModel,
  trialGrant?: TrialGrant,
) {
  const center: BillingCenterReader = {
    getWorkspaceBillingCenter: vi.fn(async () => model),
  }
  const onboarding = onboardingReader(trialGrant)
  const ctx = await bootstrapDemoApi({
    now: () => NOW,
    billingCenterReader: center,
    onboardingReader: onboarding.reader,
  })
  return {
    ctx,
    center,
    onboarding,
    authorization: await ownerAuthorization(ctx.app),
  }
}

const getBilling = (
  app: Awaited<ReturnType<typeof bootstrapDemoApi>>['app'],
  authorization: string,
  workspaceId = DEMO_WORKSPACE_ID,
) =>
  app.request(`/v1/workspaces/${workspaceId}/billing`, {
    headers: { authorization },
  })

describe('Billing Center projection route', () => {
  it('remains reachable while product access is BLOCKED so billing recovery is possible', async () => {
    const h = await harness(centerModel())

    const response = await getBilling(h.ctx.app, h.authorization)
    const body = (await response.json()) as {
      effectiveAccess: { mode: string; reason: string; source: string }
      actions: { canCheckout: boolean; canCancel: boolean; canResume: boolean }
    }

    expect(response.status).toBe(200)
    expect(body.effectiveAccess).toMatchObject({
      mode: 'BLOCKED',
      reason: 'NO_ACCESS_AUTHORITY',
      source: 'NONE',
    })
    expect(body.actions).toEqual({ canCheckout: true, canCancel: false, canResume: false })
    expect(h.center.getWorkspaceBillingCenter).toHaveBeenCalledWith(DEMO_WORKSPACE_ID, NOW)
    expect(h.onboarding.grantCalls).toEqual([DEMO_WORKSPACE_ID])
  })

  it('uses immutable TrialGrant as trial authority without synthesizing subscription access', async () => {
    const grant: TrialGrant = {
      id: 'trial_billing_center',
      granteeUserId: DEMO_USER_ID,
      workspaceId: DEMO_WORKSPACE_ID,
      grantedAt: '2026-10-10T08:00:00.000Z',
      expiresAt: '2026-10-17T08:00:00.000Z',
      trigger: 'FIRST_INTEGRATION_ACTIVATED',
      sourceConnectionId: 'conn_demo_crm',
      sourceSyncJobId: 'job_demo',
      createdAt: '2026-10-10T08:00:00.000Z',
    }
    const h = await harness(
      centerModel({
        subscription: {
          status: 'TRIALING',
          plan: null,
          currentPeriodStart: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
          canceledAt: null,
          basePlanPrice: null,
          integrationSlots: null,
        },
      }),
      grant,
    )

    const response = await getBilling(h.ctx.app, h.authorization)
    const body = (await response.json()) as {
      effectiveAccess: { mode: string; reason: string; source: string; effectiveUntil: string | null }
      actions: { canCheckout: boolean }
    }

    expect(response.status).toBe(200)
    expect(body.effectiveAccess).toMatchObject({
      mode: 'FULL',
      reason: 'TRIAL_ACTIVE',
      source: 'TRIAL_GRANT',
      effectiveUntil: grant.expiresAt,
    })
    expect(body.actions.canCheckout).toBe(true)
  })

  it('derives cancel/resume/checkout actions from existing lifecycle state only', async () => {
    const active = await harness(
      centerModel({
        subscription: {
          status: 'ACTIVE',
          plan: { code: 'START', name: 'Start' },
          currentPeriodStart: '2026-10-13T00:00:00.000Z',
          currentPeriodEnd: FUTURE,
          cancelAtPeriodEnd: false,
          canceledAt: null,
          basePlanPrice: { amountMinor: 299_000, currency: 'RUB', billingPeriod: 'MONTH' },
          integrationSlots: null,
        },
      }),
    )
    let response = await getBilling(active.ctx.app, active.authorization)
    let body = (await response.json()) as {
      actions: { canCheckout: boolean; canCancel: boolean; canResume: boolean }
    }
    expect(body.actions).toEqual({ canCheckout: false, canCancel: true, canResume: false })

    const canceling = await harness(
      centerModel({
        subscription: {
          status: 'ACTIVE',
          plan: { code: 'START', name: 'Start' },
          currentPeriodStart: '2026-10-13T00:00:00.000Z',
          currentPeriodEnd: FUTURE,
          cancelAtPeriodEnd: true,
          canceledAt: null,
          basePlanPrice: { amountMinor: 299_000, currency: 'RUB', billingPeriod: 'MONTH' },
          integrationSlots: null,
        },
      }),
    )
    response = await getBilling(canceling.ctx.app, canceling.authorization)
    body = (await response.json()) as typeof body
    expect(body.actions).toEqual({ canCheckout: false, canCancel: false, canResume: true })

    const ended = await harness(
      centerModel({
        subscription: {
          status: 'ACTIVE',
          plan: { code: 'START', name: 'Start' },
          currentPeriodStart: '2026-09-01T00:00:00.000Z',
          currentPeriodEnd: PAST,
          cancelAtPeriodEnd: false,
          canceledAt: null,
          basePlanPrice: { amountMinor: 299_000, currency: 'RUB', billingPeriod: 'MONTH' },
          integrationSlots: null,
        },
      }),
    )
    response = await getBilling(ended.ctx.app, ended.authorization)
    body = (await response.json()) as typeof body
    expect(body.actions).toEqual({ canCheckout: true, canCancel: false, canResume: false })

    const openCheckout = await harness(
      centerModel({
        openCheckout: {
          checkoutId: 'checkout_open',
          status: 'PROVIDER_PENDING',
          planCode: 'START',
          integrationSlotQuantity: 0,
          amountMinor: 299_000,
          currency: 'RUB',
          confirmationUrl: 'https://yookassa.example/confirm/open',
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
        },
      }),
    )
    response = await getBilling(openCheckout.ctx.app, openCheckout.authorization)
    body = (await response.json()) as typeof body
    expect(body.actions.canCheckout).toBe(false)
  })

  it('resolves foreign tenant authority before Billing Center or TrialGrant reads', async () => {
    const h = await harness(centerModel())
    await h.ctx.runtime.store.createWorkspace({
      id: 'ws_billing_center_foreign',
      name: 'Foreign Billing Workspace',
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

    const response = await getBilling(
      h.ctx.app,
      h.authorization,
      'ws_billing_center_foreign',
    )

    expect(response.status).toBe(404)
    expect(h.center.getWorkspaceBillingCenter).not.toHaveBeenCalled()
    expect(h.onboarding.grantCalls).toEqual([])
  })

  it('denies admin/member roles before Billing Center or TrialGrant reads', async () => {
    const h = await harness(centerModel())
    vi.mocked(h.center.getWorkspaceBillingCenter).mockClear()
    h.onboarding.grantCalls.length = 0

    for (const role of ['admin', 'member'] as const) {
      const userId = `user_billing_center_${role}`
      const session = await h.ctx.auth.issueSession(userId, 'billing-center-test')
      await h.ctx.runtime.store.addMembership({
        workspaceId: DEMO_WORKSPACE_ID,
        userId,
        role,
      })
      const response = await getBilling(h.ctx.app, `Bearer ${session.accessToken}`)
      expect(response.status).toBe(403)
    }

    expect(h.center.getWorkspaceBillingCenter).not.toHaveBeenCalled()
    expect(h.onboarding.grantCalls).toEqual([])
  })

  it('fails closed when the Billing Center read model is not composed', async () => {
    const ctx = await bootstrapDemoApi({ now: () => NOW })
    const authorization = await ownerAuthorization(ctx.app)

    const response = await getBilling(ctx.app, authorization)
    expect(response.status).toBe(503)
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      'BILLING_CENTER_UNAVAILABLE',
    )
  })
})
