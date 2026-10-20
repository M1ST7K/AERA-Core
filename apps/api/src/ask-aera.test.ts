import { AuthError, type AuthService } from '@aera/auth'
import {
  MVP_ENTITLEMENTS,
  type AiRequestMeter,
  type AiRequestUsage,
  type BillingReader,
  type OnboardingReader,
  type SubscriptionAccessState,
  type Workspace,
} from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it } from 'vitest'
import { createApp } from './app'
import { registerEffectiveEntitlementRoutes } from './effective-entitlements'

const NOW = new Date('2026-10-18T09:00:00.000Z')
const USER_ID = 'user_ask_aera'
const TOKEN = 'ask-aera-access'

function workspace(id: string): Workspace {
  return {
    id,
    name: 'Ask Aera Test',
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
}

function authService(): AuthService {
  return {
    registrationOpen: false,
    resolveAccess: async (token: string | undefined) => {
      if (token !== TOKEN) throw new AuthError('UNAUTHENTICATED')
      return { userId: USER_ID, sessionId: 'session_ask_aera' }
    },
    store: {
      getUser: async () => undefined,
    },
  } as unknown as AuthService
}

class Billing implements BillingReader {
  constructor(private readonly active: boolean) {}

  async getSubscriptionAccess(workspaceId: string): Promise<SubscriptionAccessState | undefined> {
    if (!this.active) return undefined
    return {
      workspaceId,
      status: 'ACTIVE',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    }
  }
}

class Onboarding implements OnboardingReader {
  async getWorkspaceOnboarding() {
    return undefined
  }

  async getTrialGrantForWorkspace() {
    return undefined
  }

  async getTrialGrantForGrantee() {
    return undefined
  }
}

class Meter implements AiRequestMeter {
  consumeCalls = 0

  constructor(private readonly allowed = true) {}

  private usage(): AiRequestUsage {
    return {
      limit: 500,
      used: this.allowed ? 1 : 500,
      remaining: this.allowed ? 499 : 0,
      periodStart: '2026-10-01T00:00:00.000Z',
      periodEnd: '2026-11-01T00:00:00.000Z',
    }
  }

  async getUsage() {
    return this.usage()
  }

  async consume() {
    this.consumeCalls += 1
    return { allowed: this.allowed, usage: this.usage() }
  }
}

async function setup(input: { active?: boolean; meter?: Meter } = {}) {
  const store = new MemoryTenantStore()
  const id = 'ws_ask_aera'
  await store.createWorkspace(workspace(id))
  await store.addMembership({
    workspaceId: id,
    userId: USER_ID,
    role: 'member',
    status: 'active',
    joinedAt: NOW.toISOString(),
  })
  const auth = authService()
  const runtime = { store } as unknown as IntegrationRuntime
  const app = createApp({
    runtime,
    auth,
    trackingSites: new Map(),
    corsOrigins: [],
    now: () => NOW,
  })
  const meter = input.meter ?? new Meter()
  registerEffectiveEntitlementRoutes(app, {
    auth,
    store,
    billing: new Billing(input.active ?? true),
    onboarding: new Onboarding(),
    aiRequests: meter,
    now: () => NOW,
  })
  return { app, meter, workspaceId: id, store }
}

function ask(
  app: ReturnType<typeof createApp>,
  workspaceId: string,
  body: unknown,
  authorized = true,
) {
  return app.request(`http://aera.test/v1/workspaces/${workspaceId}/ask-aera`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(authorized ? { authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

describe('Ask Aera HTTP route', () => {
  it('authenticates before reading product data or spending quota', async () => {
    const { app, meter, workspaceId } = await setup()
    const response = await ask(app, workspaceId, { message: 'выручка за неделю' }, false)

    expect(response.status).toBe(401)
    expect(meter.consumeCalls).toBe(0)
  })

  it('fails closed for a foreign workspace before spending quota', async () => {
    const { app, meter } = await setup()
    const response = await ask(app, 'ws_foreign', { message: 'выручка за неделю' })

    expect(response.status).toBe(404)
    expect(meter.consumeCalls).toBe(0)
  })

  it('allows no-card free product access and spends quota once', async () => {
    const { app, meter, workspaceId } = await setup({ active: false })
    const response = await ask(app, workspaceId, { message: 'выручка за неделю' })
    const body = (await response.json()) as { recognized: boolean; kind: string }

    expect(response.status).toBe(200)
    expect(body).toMatchObject({ recognized: true, kind: 'metric' })
    expect(meter.consumeCalls).toBe(1)
  })

  it('validates message and locale at the HTTP boundary', async () => {
    const { app, meter, workspaceId } = await setup()

    expect((await ask(app, workspaceId, { message: '   ' })).status).toBe(400)
    expect((await ask(app, workspaceId, { message: 'выручка', locale: 'de' })).status).toBe(400)
    expect(meter.consumeCalls).toBe(0)
  })

  it('does not spend AI quota for help or source-status questions', async () => {
    const { app, meter, workspaceId } = await setup()

    const help = await ask(app, workspaceId, { message: 'привет', locale: 'ru' })
    const helpBody = (await help.json()) as {
      recognized: boolean
      kind: string
      aiRequests: unknown
    }
    expect(help.status).toBe(200)
    expect(helpBody).toMatchObject({ recognized: false, kind: 'help', aiRequests: null })

    const sources = await ask(app, workspaceId, {
      message: 'какие источники подключены?',
      locale: 'ru',
    })
    const sourcesBody = (await sources.json()) as {
      recognized: boolean
      kind: string
      sources: unknown[]
    }
    expect(sources.status).toBe(200)
    expect(sourcesBody).toMatchObject({ recognized: true, kind: 'sources', sources: [] })
    expect(meter.consumeCalls).toBe(0)
  })

  it('returns 429 with current usage when a recognized business question exhausts quota', async () => {
    const meter = new Meter(false)
    const { app, workspaceId } = await setup({ meter })
    const response = await ask(app, workspaceId, {
      message: 'что изменилось за неделю?',
      locale: 'ru',
    })
    const body = (await response.json()) as {
      error: { code: string; fields?: Record<string, string> }
    }

    expect(response.status).toBe(429)
    expect(body.error.code).toBe('AI_REQUEST_LIMIT_REACHED')
    expect(body.error.fields).toMatchObject({ used: '500', limit: '500' })
    expect(meter.consumeCalls).toBe(1)
  })

  it('spends one request and returns semantic-layer output for a recognized metric', async () => {
    const { app, meter, workspaceId } = await setup()
    const response = await ask(app, workspaceId, {
      message: 'какая выручка за неделю?',
      locale: 'ru',
    })
    const body = (await response.json()) as {
      recognized: boolean
      kind: string
      answer: string
      periodDays: number | null
      aiRequests: AiRequestUsage | null
    }

    expect(response.status).toBe(200)
    expect(body.recognized).toBe(true)
    expect(body.kind).toBe('metric')
    expect(body.answer.length).toBeGreaterThan(0)
    expect(body.answer).not.toContain('<b>')
    expect(body.periodDays).toBe(7)
    expect(body.aiRequests?.used).toBe(1)
    expect(meter.consumeCalls).toBe(1)
  })

  it('binds structured context and ignores client-supplied money', async () => {
    const { app, meter, workspaceId, store } = await setup()
    const response = await ask(app, workspaceId, {
      message: 'что с выручкой?',
      locale: 'ru',
      briefId: 'first',
      metricKeys: ['verified_paid_revenue'],
      evidence: [{ metricKey: 'verified_paid_revenue', current: 999_999_999, comparison: 1 }],
    })
    const body = (await response.json()) as {
      recognized: boolean
      kind: string
      answer: string
      context: {
        briefId: string | null
        metricKeys: string[]
        evidence: Array<{ metricKey: string; current: number | null }>
      }
    }

    expect(response.status).toBe(200)
    expect(body.kind).toBe('brief')
    expect(body.context.briefId).toBe('first')
    expect(body.context.metricKeys).toContain('verified_paid_revenue')
    expect(body.context.evidence[0]?.metricKey).toBe('verified_paid_revenue')
    expect(body.context.evidence[0]?.current).not.toBe(999_999_999)
    expect(body.answer).not.toContain('999999999')
    expect(meter.consumeCalls).toBe(1)

    const audit = await (await store.forWorkspace(workspaceId)).listAudit()
    expect(
      audit.some(
        (entry) => entry.action === 'value_event_recorded' && entry.details['kind'] === 'ASK_AERA',
      ),
    ).toBe(true)
    expect(JSON.stringify(audit)).not.toMatch(/"ip"|userAgent|999999999/)
  })

  it('fails closed for an unknown insight without spending quota', async () => {
    const { app, meter, workspaceId } = await setup()
    const response = await ask(app, workspaceId, {
      message: 'разбери этот инсайт',
      insightId: 'missing-insight',
    })
    const body = (await response.json()) as { error: { code: string } }

    expect(response.status).toBe(404)
    expect(body.error.code).toBe('INSIGHT_NOT_FOUND')
    expect(meter.consumeCalls).toBe(0)
  })
})
