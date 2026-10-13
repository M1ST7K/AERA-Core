import type { AuthSessionDto } from '@aera/contracts'
import type { InvestigationMutationResponseDto } from '@aera/contracts/investigations'
import type { SignalsDto } from '@aera/contracts/signals'
import {
  createPgliteDb,
  DrizzleInvestigationStore,
  investigations,
  workspaceMemberships,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from '@aera/db'
import {
  type BillingReader,
  type OnboardingReader,
  type SubscriptionAccessState,
  type TrialGrant,
} from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const NOW = '2026-10-13T09:30:00.000Z'

type DemoContext = Awaited<ReturnType<typeof bootstrapDemoApi>>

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
          currentPeriodEnd: '2026-11-13T09:30:00.000Z',
        },
      ],
    ]),
  )
}

async function seedInvestigationDb(): Promise<{
  db: PgliteDb
  close: () => Promise<void>
  store: DrizzleInvestigationStore
}> {
  const { db, close } = await createPgliteDb()
  await db.insert(workspaces).values({
    id: DEMO_WORKSPACE_ID,
    name: 'Demo Investigation Workspace',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: true,
  })
  await db.insert(workspaceMemberships).values({
    id: 'membership_demo_investigations',
    workspaceId: DEMO_WORKSPACE_ID,
    userId: DEMO_USER_ID,
    role: 'owner',
    status: 'active',
  })
  return {
    db,
    close,
    store: new DrizzleInvestigationStore(db as unknown as AeraDatabase),
  }
}

async function demoSession(ctx: DemoContext): Promise<string> {
  const response = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  const session = (await response.json()) as AuthSessionDto
  return session.accessToken
}

function authHeaders(token: string, idempotencyKey?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...(idempotencyKey ? { 'x-aera-idempotency-key': idempotencyKey } : {}),
  }
}

async function createInvestigation(ctx: DemoContext, token: string, key = 'create-1') {
  const response = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/investigations`, {
    method: 'POST',
    headers: authHeaders(token, key),
    body: JSON.stringify({ title: 'Investigate October revenue' }),
  })
  return {
    response,
    body: (await response.json()) as InvestigationMutationResponseDto,
  }
}

describe('Investigation routes', () => {
  it('requires authentication and exposes no persistence detail', async () => {
    const ctx = await bootstrapDemoApi({ now: () => new Date(NOW) })

    const response = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/investigations`,
    )

    expect(response.status).toBe(401)
  })

  it('returns a safe 503 for authorized demo use when no durable Investigation seam is supplied', async () => {
    const ctx = await bootstrapDemoApi({ now: () => new Date(NOW) })
    const token = await demoSession(ctx)

    const response = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/investigations`,
      { headers: authHeaders(token) },
    )
    const body = (await response.json()) as { error: { code: string } }

    expect(response.status).toBe(503)
    expect(body.error.code).toBe('INVESTIGATIONS_UNAVAILABLE')
  })

  it('resolves tenant authority before commercial state', async () => {
    const billing = activeBilling()
    const onboarding = new OnboardingReaderSpy()
    const ctx = await bootstrapDemoApi({
      now: () => new Date(NOW),
      billingReader: billing,
      onboardingReader: onboarding,
    })
    const token = await demoSession(ctx)
    await ctx.runtime.store.createWorkspace({
      id: 'ws_investigations_foreign',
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

    const response = await ctx.app.request('/v1/workspaces/ws_investigations_foreign/investigations', {
      headers: authHeaders(token),
    })

    expect(response.status).toBe(404)
    expect(billing.calls).toEqual([])
    expect(onboarding.workspaceGrantCalls).toEqual([])
  })

  it('blocks product writes before touching durable Investigation state', async () => {
    const persistence = await seedInvestigationDb()
    try {
      const billing = new BillingReaderSpy()
      const onboarding = new OnboardingReaderSpy()
      const ctx = await bootstrapDemoApi({
        now: () => new Date(NOW),
        investigationStore: persistence.store,
        billingReader: billing,
        onboardingReader: onboarding,
      })
      const token = await demoSession(ctx)

      const response = await ctx.app.request(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/investigations`,
        {
          method: 'POST',
          headers: authHeaders(token, 'blocked-create'),
          body: JSON.stringify({ title: 'Must not persist' }),
        },
      )
      const body = (await response.json()) as { error: { code: string } }

      expect(response.status).toBe(403)
      expect(body.error.code).toBe('PRODUCT_ACCESS_BLOCKED')
      expect((await persistence.db.select().from(investigations)).length).toBe(0)
      expect(billing.calls).toEqual([DEMO_WORKSPACE_ID])
      expect(onboarding.workspaceGrantCalls).toEqual([DEMO_WORKSPACE_ID])
    } finally {
      await persistence.close()
    }
  })

  it('creates and exactly replays a durable Investigation through the protected route', async () => {
    const persistence = await seedInvestigationDb()
    try {
      const ctx = await bootstrapDemoApi({
        now: () => new Date(NOW),
        investigationStore: persistence.store,
      })
      const token = await demoSession(ctx)

      const first = await createInvestigation(ctx, token)
      const replay = await createInvestigation(ctx, token)

      expect(first.response.status).toBe(201)
      expect(first.body.replayed).toBe(false)
      expect(first.body.investigation.investigation).toMatchObject({
        workspaceId: DEMO_WORKSPACE_ID,
        ownerUserId: DEMO_USER_ID,
        version: 1,
        status: 'open',
      })
      expect(replay.response.status).toBe(201)
      expect(replay.body.replayed).toBe(true)
      expect(replay.body.investigation).toEqual(first.body.investigation)
      expect((await persistence.db.select().from(investigations)).length).toBe(1)
    } finally {
      await persistence.close()
    }
  })

  it('requires idempotency and rejects client-authored Signal snapshot fields', async () => {
    const persistence = await seedInvestigationDb()
    try {
      const ctx = await bootstrapDemoApi({
        now: () => new Date(NOW),
        investigationStore: persistence.store,
      })
      const token = await demoSession(ctx)

      const missingKey = await ctx.app.request(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/investigations`,
        {
          method: 'POST',
          headers: authHeaders(token),
          body: JSON.stringify({ title: 'Missing key' }),
        },
      )
      expect(missingKey.status).toBe(400)

      const created = await createInvestigation(ctx, token, 'create-spoof-test')
      const investigationId = created.body.investigation.investigation.id
      const spoof = await ctx.app.request(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/investigations/${investigationId}/timeline`,
        {
          method: 'POST',
          headers: authHeaders(token, 'signal-spoof'),
          body: JSON.stringify({
            type: 'signal',
            baseVersion: 1,
            signalId: 'fake-signal',
            period: {
              from: '2026-09-13T09:30:00.000Z',
              to: NOW,
            },
            signalSnapshot: { id: 'client-authored' },
            evidence: [{ id: 'client-authored' }],
          }),
        },
      )

      expect(spoof.status).toBe(400)
      expect((await persistence.store.get(DEMO_WORKSPACE_ID, investigationId)).investigation.version).toBe(1)
    } finally {
      await persistence.close()
    }
  })

  it('snapshots the authorized server Signal/Evidence bundle and replays it exactly', async () => {
    const persistence = await seedInvestigationDb()
    try {
      const ctx = await bootstrapDemoApi({
        now: () => new Date(NOW),
        investigationStore: persistence.store,
      })
      const token = await demoSession(ctx)
      const created = await createInvestigation(ctx, token, 'create-signal-test')
      const investigationId = created.body.investigation.investigation.id

      const signalsResponse = await ctx.app.request(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/signals`,
        { headers: authHeaders(token) },
      )
      const bundle = (await signalsResponse.json()) as SignalsDto
      const signal = bundle.signals.find((candidate) => candidate.evidenceRefs.length > 0)
      expect(signalsResponse.status).toBe(200)
      expect(signal).toBeDefined()
      if (!signal) throw new Error('Demo must expose at least one evidenced Signal')

      const attach = await ctx.app.request(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/investigations/${investigationId}/timeline`,
        {
          method: 'POST',
          headers: authHeaders(token, 'signal-attach-1'),
          body: JSON.stringify({
            type: 'signal',
            baseVersion: 1,
            signalId: signal.id,
            period: bundle.period,
          }),
        },
      )
      const attached = (await attach.json()) as InvestigationMutationResponseDto
      expect(attach.status).toBe(201)
      expect(attached.replayed).toBe(false)
      expect(attached.investigation.investigation.version).toBe(2)
      const snapshot = attached.investigation.signalAttachments[0]
      expect(snapshot?.signal).toEqual(signal)

      const evidenceById = new Map(bundle.evidence.map((item) => [item.ref.id, item]))
      expect(snapshot?.evidence).toEqual(
        signal.evidenceRefs.map((reference) => evidenceById.get(reference.id)),
      )

      const replay = await ctx.app.request(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/investigations/${investigationId}/timeline`,
        {
          method: 'POST',
          headers: authHeaders(token, 'signal-attach-1'),
          body: JSON.stringify({
            type: 'signal',
            baseVersion: 1,
            signalId: signal.id,
            period: bundle.period,
          }),
        },
      )
      const replayed = (await replay.json()) as InvestigationMutationResponseDto
      expect(replay.status).toBe(201)
      expect(replayed.replayed).toBe(true)
      expect(replayed.investigation).toEqual(attached.investigation)
    } finally {
      await persistence.close()
    }
  })
})
