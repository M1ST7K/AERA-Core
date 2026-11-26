import { AuthError, type AuthService } from '@aera/auth'
import { parseRestConfig } from '@aera/connector-rest'
import {
  MVP_ENTITLEMENTS,
  defineCapabilities,
  type AiRequestMeter,
  type AiRequestUsage,
  type BillingReader,
  type OnboardingReader,
  type SubscriptionAccessState,
  type Workspace,
  type WorkspaceRole,
  type Connection,
  type CanonicalRecord,
} from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import {
  MemoryAccessPolicyStore,
  MemoryAskAeraHistoryStore,
  MemoryCrmStore,
  type AccessPolicyStore,
  type DrizzleAskMoyskladNativeStore,
  type DrizzleAskSourceNativeStore,
} from '@aera/db'
import type { AskAeraResponseDto } from '@aera/contracts/ask-aera'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from './app'
import {
  registerEffectiveEntitlementRoutes,
  type EffectiveEntitlementRouteDeps,
} from './effective-entitlements'
import type { AskMoyskladScopeReader } from './ask-aera-moysklad-scope'
import type { AskFieldReadReader } from './ask-aera-field-read'
import { askArchiveScopeHistoryFixture } from '../../../packages/connector-rest/src/ask-scope-history.fixture'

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

function authService(session: { id: string } = { id: 'session_ask_aera' }): AuthService {
  return {
    registrationOpen: false,
    resolveAccess: async (token: string | undefined) => {
      if (token !== TOKEN) throw new AuthError('UNAUTHENTICATED')
      return { userId: USER_ID, sessionId: session.id }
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

async function setup(
  input: {
    active?: boolean
    meter?: Meter
    cloudRu?: boolean
    session?: { id: string }
    askHistory?: MemoryAskAeraHistoryStore
    moyskladScopeReader?: AskMoyskladScopeReader
    askFieldReader?: AskFieldReadReader
    askMoyskladNative?: Pick<DrizzleAskMoyskladNativeStore, 'inspect'>
    sourceNativeGrants?: DrizzleAskSourceNativeStore
    sourceNativeRead?: EffectiveEntitlementRouteDeps['sourceNativeRead']
    role?: WorkspaceRole
    askProductFacts?: EffectiveEntitlementRouteDeps['askProductFacts']
    askCrm?: EffectiveEntitlementRouteDeps['askCrm']
    askAccessPolicies?: AccessPolicyStore
    askAgent?: EffectiveEntitlementRouteDeps['askAgent']
  } = {},
) {
  const store = new MemoryTenantStore()
  const id = 'ws_ask_aera'
  await store.createWorkspace(workspace(id))
  await store.addMembership({
    workspaceId: id,
    userId: USER_ID,
    role: input.role ?? 'member',
    status: 'active',
    joinedAt: NOW.toISOString(),
  })
  const auth = authService(input.session)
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
    ...(input.cloudRu
      ? { cloudRu: { apiKey: 'test-key', fastModel: 'fast', qualityModel: 'quality' } }
      : {}),
    ...(input.askHistory ? { askHistory: input.askHistory } : {}),
    ...(input.moyskladScopeReader ? { moyskladScopeReader: input.moyskladScopeReader } : {}),
    ...(input.askFieldReader ? { askFieldReader: input.askFieldReader } : {}),
    ...(input.askMoyskladNative ? { askMoyskladNative: input.askMoyskladNative } : {}),
    ...(input.sourceNativeGrants ? { sourceNativeGrants: input.sourceNativeGrants } : {}),
    ...(input.sourceNativeRead ? { sourceNativeRead: input.sourceNativeRead } : {}),
    ...(input.askProductFacts ? { askProductFacts: input.askProductFacts } : {}),
    ...(input.askCrm ? { askCrm: input.askCrm } : {}),
    ...(input.askAccessPolicies ? { askAccessPolicies: input.askAccessPolicies } : {}),
    askAgent: input.askAgent ?? { enabled: false },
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

  it('adds typed blocks to a metric answer and keeps an unknown value null (ADR-025)', async () => {
    const { app, workspaceId } = await setup()
    const response = await ask(app, workspaceId, { message: 'выручка за неделю' })
    const body = (await response.json()) as AskAeraResponseDto
    expect(body.kind).toBe('metric')
    const metric = body.blocks?.find((block) => block.type === 'metric')
    expect(metric).toMatchObject({
      type: 'metric',
      metricKey: 'verified_paid_revenue',
      value: null,
      comparison: null,
      delta: null,
      unit: 'money',
      revenueType: 'VERIFIED_PAID_REVENUE',
      period: { days: 7 },
      pin: { kind: 'metric_widget', widget: { metricId: 'a.verified_paid_revenue', days: '7' } },
    })
    expect(metric && 'unavailableReason' in metric && metric.unavailableReason).toBeTruthy()
    expect(body.followUps?.length).toBeGreaterThanOrEqual(2)
    expect(body.followUps!.length).toBeLessThanOrEqual(4)
  })

  it('answers through the agent only when the flag is on, with «—» for unknown and no credit', async () => {
    const off = await setup()
    const offBody = (await (
      await ask(off.app, off.workspaceId, { message: 'Сколько мы заработали за неделю?' })
    ).json()) as AskAeraResponseDto
    // Today the regex cascade does not recognise «заработали»: the help text comes back.
    expect(offBody.kind).toBe('help')

    const on = await setup({ askAgent: { enabled: true, model: null } })
    const response = await ask(on.app, on.workspaceId, {
      message: 'Сколько мы заработали за неделю?',
    })
    const body = (await response.json()) as AskAeraResponseDto
    expect(response.status).toBe(200)
    expect(body.kind).toBe('open')
    expect(body.blocks?.[0]).toMatchObject({ type: 'text' })
    expect(body.answer).toContain('—')
    expect(body.answer).not.toMatch(/\b0\s*₽/)
    expect(body.blocks?.find((block) => block.type === 'metric')).toMatchObject({ value: null })
    // Answered from Core facts without the model: free (owner decision on credits).
    expect(on.meter.consumeCalls).toBe(0)
  })

  it('prompts for a separate CRM write confirmation without changing records or spending quota', async () => {
    const { app, meter, workspaceId } = await setup()
    const request = await ask(app, workspaceId, {
      message: 'Создай задачу в amoCRM для клиента',
    })
    expect(request.status).toBe(200)
    const proposed = (await request.json()) as {
      kind: string
      answer: string
      aiRequests: unknown
    }
    expect(proposed.kind).toBe('confirmation_required')
    expect(proposed.answer).toContain('пока не подготовлено')
    expect(proposed.answer).toContain('Данные не изменены')
    expect(proposed.aiRequests).toBeNull()
    expect(meter.consumeCalls).toBe(0)

    const unbound = await ask(app, workspaceId, { message: 'Подтверждаю' })
    expect(unbound.status).toBe(200)
    const reply = (await unbound.json()) as { kind: string; answer: string }
    expect(reply.kind).toBe('confirmation_required')
    expect(reply.answer).toContain('Нет подготовленного действия')
    expect(meter.consumeCalls).toBe(0)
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

  it('hands the iPhone product-coverage verdict to the model instead of inventing a ranking', async () => {
    const { app, meter, workspaceId } = await setup({ cloudRu: true })
    const calls: Array<{ messages: Array<{ role: string; content: string }> }> = []
    const model = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)))
      return Response.json({
        choices: [{ message: { content: 'Товарных продаж в данных пока нет.' } }],
      })
    })
    try {
      const response = await ask(app, workspaceId, {
        message: 'Какие товары продаются лучше всего?',
        locale: 'ru',
      })
      const body = (await response.json()) as { kind: string; answer: string; recognized: boolean }
      expect(response.status).toBe(200)
      expect(body).toMatchObject({ kind: 'open', recognized: true })
      expect(body.answer).toBe('Товарных продаж в данных пока нет.')
      // The model sees Core's verdict as a verified fact, so it cannot rank from deal totals.
      expect(calls).toHaveLength(1)
      expect(calls[0]!.messages[0]!.content).toContain('нет подтверждённых товарных позиций')
      expect(meter.consumeCalls).toBe(1)
    } finally {
      model.mockRestore()
    }
  })

  it('identifies connected MoySklad for an authorized owner without disclosing raw records', async () => {
    const { app, meter, workspaceId, store } = await setup({ role: 'owner', cloudRu: true })
    const config = parseRestConfig({
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      template: 'moysklad',
      auth: { kind: 'bearer' },
      resources: [
        { key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' },
      ],
    })
    if (!config.ok) throw new Error('fixture invalid')
    const connection = {
      id: 'conn_moysklad',
      workspaceId,
      providerKey: 'rest-api',
      displayName: 'MoySklad',
      health: { status: 'healthy' },
      config: config.value,
    } as unknown as Connection
    const originalForWorkspace = store.forWorkspace.bind(store)
    const repoSpy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const workspaceRepo = await originalForWorkspace(id)
      vi.spyOn(workspaceRepo, 'listConnections').mockResolvedValue([connection])
      return workspaceRepo
    })
    const model = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('no model call allowed')
    })
    try {
      const response = await ask(app, workspaceId, {
        message: 'Какие товары продаются лучше всего?',
        locale: 'ru',
      })
      const body = (await response.json()) as {
        kind: string
        answer: string
        sources: Array<{ id: string }>
      }
      expect(response.status).toBe(200)
      expect(body.kind).toBe('open')
      expect(body.answer).toContain('МойСклад уже подключён')
      expect(body.answer).toContain('Переподключать МойСклад не нужно')
      expect(body.sources[0]?.id).toBe('conn_moysklad')
      expect(meter.consumeCalls).toBe(0)
      expect(model).not.toHaveBeenCalled()
    } finally {
      repoSpy.mockRestore()
      model.mockRestore()
    }
  })

  it('shows actual owner MoySklad grant inside Website ASK without model rewrite or AI quota', async () => {
    const archive = {
      grantSummary: vi.fn(async () => ({
        collections: ['customerorder', 'product', 'retaildemand', 'retailsalesreturn'],
        approvedAt: '2026-10-01T10:00:00.000Z',
        expiresAt: '2026-12-01T10:00:00.000Z',
      })),
      coverage: vi.fn(async () => {
        throw new Error('permission summary does not fetch record counts')
      }),
    } as unknown as AskMoyskladScopeReader
    const { app, meter, workspaceId, store } = await setup({
      role: 'owner',
      cloudRu: true,
      moyskladScopeReader: archive,
    })
    const config = parseRestConfig({
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      template: 'moysklad',
      auth: { kind: 'bearer' },
      resources: [
        { key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' },
      ],
    })
    if (!config.ok) throw new Error('fixture invalid')
    const connection = {
      id: 'conn_moysklad',
      workspaceId,
      providerKey: 'rest-api',
      displayName: 'MoySklad',
      health: { status: 'healthy' },
      config: config.value,
    } as unknown as Connection
    const original = store.forWorkspace.bind(store)
    const repoSpy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([connection])
      return repo
    })
    const model = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Cloud model must not see archive grant')
    })
    try {
      const response = await ask(app, workspaceId, {
        message: 'Какие разрешения я дал МойСклад?',
        locale: 'ru',
      })
      const payload = (await response.json()) as {
        kind: string
        answer: string
        aiRequests: unknown
        sources: Array<{ id: string }>
      }
      expect(response.status).toBe(200)
      expect(payload.kind).toBe('open')
      expect(payload.answer).toContain('4 категорий')
      expect(payload.answer).toContain('не доказательство всех прав токена')
      expect(payload.sources[0]?.id).toBe('conn_moysklad')
      expect(payload.aiRequests).toBeNull()
      expect(meter.consumeCalls).toBe(0)
      expect(model).not.toHaveBeenCalled()
    } finally {
      repoSpy.mockRestore()
      model.mockRestore()
    }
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

describe('Ask Aera open questions and history', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubModel(answer: string | null) {
    const calls: Array<{ messages: Array<{ role: string; content: string }> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        calls.push(JSON.parse(String(init.body)))
        if (answer === null) return new Response('Not enough money', { status: 402 })
        return Response.json({ choices: [{ message: { content: answer } }] })
      }),
    )
    return calls
  }

  function history(app: ReturnType<typeof createApp>, workspaceId: string) {
    return app.request(`http://aera.test/v1/workspaces/${workspaceId}/ask-aera/history`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
  }

  it('keeps answer blocks in the history so the cards render again after a reload', async () => {
    const askHistory = new MemoryAskAeraHistoryStore()
    const { app, workspaceId } = await setup({ askHistory, role: 'owner' })
    const answered = (await (
      await ask(app, workspaceId, { message: 'выручка за неделю' })
    ).json()) as AskAeraResponseDto
    expect(answered.blocks?.length).toBeGreaterThan(0)
    const body = (await (await history(app, workspaceId)).json()) as {
      messages: Array<{ role: string; blocks?: unknown[] }>
    }
    const assistant = body.messages.find((message) => message.role === 'assistant')
    expect(assistant?.blocks).toEqual(answered.blocks)
    expect(body.messages.find((message) => message.role === 'user')?.blocks).toBeUndefined()
  })

  it('answers a question with an attached file through the model, once, and keeps only the file name', async () => {
    const calls = stubModel('В файле 3 строки продаж.')
    const askHistory = new MemoryAskAeraHistoryStore()
    const { app, meter, workspaceId } = await setup({ cloudRu: true, askHistory, role: 'owner' })
    const response = await ask(app, workspaceId, {
      // A recognized KPI question still goes to the model when a file is attached.
      message: 'выручка за неделю',
      locale: 'ru',
      attachments: [{ name: 'продажи.csv', text: 'товар;сумма\nЧай;100\nКофе;200\nСахар;50' }],
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      kind: 'open',
      answer: 'В файле 3 строки продаж.',
    })
    expect(calls).toHaveLength(1)
    const user = calls[0]!.messages.at(-1)!
    expect(user.role).toBe('user')
    expect(user.content).toContain('<attached-file name="продажи.csv">')
    expect(user.content).toContain('Кофе;200')
    expect(meter.consumeCalls).toBe(1)
    const saved = await askHistory.listSession(workspaceId, USER_ID, 'session_ask_aera', 10)
    expect(saved[0]?.text).toBe('выручка за неделю\n\n📎 продажи.csv')
    expect(JSON.stringify(saved)).not.toContain('Кофе;200')
  })

  it('rejects malformed or oversized attachments before spending quota', async () => {
    stubModel('never')
    const { app, meter, workspaceId } = await setup({ cloudRu: true, role: 'owner' })
    for (const attachments of [
      'file',
      [{ name: '', text: 'x' }],
      [{ name: 'a.txt', text: 'x'.repeat(30_001) }],
      Array.from({ length: 4 }, (_, i) => ({ name: `${i}.txt`, text: 'x' })),
    ]) {
      const response = await ask(app, workspaceId, {
        message: 'что в файле?',
        locale: 'ru',
        attachments,
      })
      expect(response.status).toBe(400)
    }
    expect(meter.consumeCalls).toBe(0)
  })

  it('refuses a file question when the model is not configured instead of answering without the file', async () => {
    const { app, meter, workspaceId } = await setup({ role: 'owner' })
    const response = await ask(app, workspaceId, {
      message: 'что в файле?',
      locale: 'ru',
      attachments: [{ name: 'a.txt', text: 'данные' }],
    })
    expect(response.status).toBe(503)
    expect(meter.consumeCalls).toBe(0)
  })

  it('does not charge a file question when the model fails', async () => {
    stubModel(null)
    const { app, meter, workspaceId } = await setup({ cloudRu: true, role: 'owner' })
    const response = await ask(app, workspaceId, {
      message: 'что в файле?',
      locale: 'ru',
      attachments: [{ name: 'a.txt', text: 'данные' }],
    })
    expect(response.status).toBe(503)
    expect(meter.consumeCalls).toBe(0)
  })

  it('explains a recognized financial answer with the model, using Core numbers, for one request', async () => {
    const calls = stubModel('За неделю выручка такая, как посчитала AERA.')
    const { app, meter, workspaceId } = await setup({ cloudRu: true, role: 'owner' })
    const response = await ask(app, workspaceId, { message: 'выручка за неделю', locale: 'ru' })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { kind: string; recognized: boolean; answer: string }
    expect(payload).toMatchObject({ kind: 'open', recognized: true })
    expect(payload.answer).toBe('За неделю выручка такая, как посчитала AERA.')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.messages[0]!.content).toContain(
      "AERA's own calculation for this exact question",
    )
    // Core already spent the request for this question; the model call does not spend another.
    expect(meter.consumeCalls).toBe(1)
  })

  it('returns the Core answer when the model fails on a recognized question', async () => {
    stubModel(null)
    const { app, workspaceId } = await setup({ cloudRu: true, role: 'owner' })
    const response = await ask(app, workspaceId, { message: 'выручка за неделю', locale: 'ru' })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { kind: string; recognized: boolean }
    expect(payload).toMatchObject({ kind: 'metric', recognized: true })
  })

  it('does not forward prior recognized business answers as free-form model history', async () => {
    const calls = stubModel('Понятно')
    const askHistory = new MemoryAskAeraHistoryStore()
    const { app, workspaceId } = await setup({ cloudRu: true, askHistory, role: 'owner' })
    await askHistory.append([
      {
        id: 'recognized_user',
        workspaceId,
        userId: USER_ID,
        sessionId: 'session_ask_aera',
        role: 'user',
        kind: null,
        text: 'Подведи итоги по клиентам',
        createdAt: '2026-10-18T08:00:00.000Z',
      },
      {
        id: 'recognized_answer',
        workspaceId,
        userId: USER_ID,
        sessionId: 'session_ask_aera',
        role: 'assistant',
        kind: 'changes',
        text: 'PRIVATE_CUSTOMER_DETAIL_FROM_DIRECT_REPORT',
        createdAt: '2026-10-18T08:00:01.000Z',
      },
    ])
    const response = await ask(app, workspaceId, {
      message: 'Дай общие рекомендации по работе',
      locale: 'ru',
    })
    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    const request = JSON.stringify(calls[0])
    expect(request).not.toContain('PRIVATE_CUSTOMER_DETAIL_FROM_DIRECT_REPORT')
    expect(request).not.toContain('Подведи итоги по клиентам')
  })

  it('does not return a model result when role is revoked mid-inference', async () => {
    const { app, workspaceId, store } = await setup({ cloudRu: true, role: 'owner' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await store.addMembership({
          workspaceId,
          userId: USER_ID,
          role: 'member',
          status: 'active',
          joinedAt: NOW.toISOString(),
        })
        return Response.json({ choices: [{ message: { content: 'Sensitive model response' } }] })
      }),
    )
    const response = await ask(app, workspaceId, {
      message: 'Дай общие рекомендации по работе',
      locale: 'ru',
    })
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain('Sensitive model response')
  })

  it('keeps owner source-grant inventory out of later Cloud.ru prompts, including old stored answers', async () => {
    const fixture = askArchiveScopeHistoryFixture()
    const calls = stubModel('Новый ответ без архивной сводки.')
    const askHistory = new MemoryAskAeraHistoryStore()
    const reader = {
      grantSummary: vi.fn(async () => ({
        collections: fixture.categories,
        approvedAt: '2026-10-01T10:00:00.000Z',
        expiresAt: '2026-12-01T10:00:00.000Z',
      })),
      coverage: vi.fn(async () => {
        throw new Error('permissions-only question must not read rows')
      }),
    } as unknown as AskMoyskladScopeReader
    const { app, workspaceId, store, meter } = await setup({
      role: 'owner',
      cloudRu: true,
      askHistory,
      moyskladScopeReader: reader,
    })
    const config = parseRestConfig(fixture.restConfig)
    if (!config.ok) throw new Error('fixture invalid')
    const connection = {
      id: 'conn_grant',
      workspaceId,
      providerKey: 'rest-api',
      displayName: fixture.displayName,
      health: { status: 'healthy' },
      config: config.value,
    } as unknown as Connection
    const original = store.forWorkspace.bind(store)
    let injectSource = true
    const sourceSpy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      if (injectSource) vi.spyOn(repo, 'listConnections').mockResolvedValue([connection])
      return repo
    })
    try {
      // Simulate an older source-grant answer stored before the history privacy fix.
      await askHistory.append([
        {
          id: 'scope-old-user',
          workspaceId,
          userId: USER_ID,
          sessionId: 'session_ask_aera',
          role: 'user',
          kind: null,
          text: fixture.previousQuestion,
          createdAt: '2026-10-18T08:00:00.000Z',
        },
        {
          id: 'scope-old-answer',
          workspaceId,
          userId: USER_ID,
          sessionId: 'session_ask_aera',
          role: 'assistant',
          kind: 'open',
          text: fixture.previousAnswer,
          createdAt: '2026-10-18T08:00:01.000Z',
        },
      ])
      const permitted = await ask(app, workspaceId, {
        message: fixture.question,
        locale: 'ru',
      })
      expect(permitted.status).toBe(200)
      const scope = (await permitted.json()) as { answer: string; kind: string }
      expect(scope.kind).toBe('open')
      expect(scope.answer).toContain(fixture.sensitiveCategory)
      expect(calls).toHaveLength(0)
      expect(meter.consumeCalls).toBe(0)

      injectSource = false
      const following = await ask(app, workspaceId, {
        message: 'Расскажи что-нибудь полезное на сегодня',
        locale: 'ru',
      })
      expect(following.status).toBe(200)
      expect(calls).toHaveLength(1)
      const disclosure = JSON.stringify(calls[0])
      expect(disclosure).not.toContain(fixture.sensitiveToken)
      expect(disclosure).not.toContain(fixture.sensitiveCategory)
      expect(disclosure).not.toContain('архивное чтение')
      const saved = await askHistory.listSession(workspaceId, USER_ID, 'session_ask_aera', 30)
      expect(
        saved.some(
          (turn) =>
            turn.text.includes(fixture.sensitiveCategory) &&
            turn.role === 'assistant' &&
            turn.kind === 'sources',
        ),
      ).toBe(true)
    } finally {
      sourceSpy.mockRestore()
    }
  })

  it('answers a free-form question from Core facts and spends one request after the model answers', async () => {
    const calls = stubModel('Данных о складе нет, но выручка за 30 дней — 0 ₽.')
    const askHistory = new MemoryAskAeraHistoryStore()
    const { app, meter, workspaceId } = await setup({ cloudRu: true, askHistory })

    const response = await ask(app, workspaceId, { message: 'как дела со складом?' })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toMatchObject({ recognized: true, kind: 'open', periodDays: 30 })
    expect(body.answer).toBe('Данных о складе нет, но выручка за 30 дней — 0 ₽.')
    expect(meter.consumeCalls).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.messages[0]!.content).toContain('Verified company facts')
    expect(calls[0]!.messages.at(-1)).toEqual({ role: 'user', content: 'как дела со складом?' })
  })

  it('keeps history across logins but sends the model only the current login session', async () => {
    const calls = stubModel('ответ')
    const askHistory = new MemoryAskAeraHistoryStore()
    const session = { id: 'session_one' }
    const { app, workspaceId } = await setup({ cloudRu: true, askHistory, session })

    await ask(app, workspaceId, { message: 'первый вопрос' })
    await ask(app, workspaceId, { message: 'второй вопрос' })
    expect(calls[1]!.messages.map((message) => message.content)).toEqual([
      expect.stringContaining('Verified company facts'),
      'первый вопрос',
      'ответ',
      'второй вопрос',
    ])

    session.id = 'session_two'
    await ask(app, workspaceId, { message: 'новый вход' })
    expect(calls[2]!.messages).toHaveLength(2)

    const listed = await (await history(app, workspaceId)).json()
    expect(listed.messages).toHaveLength(6)
    expect(
      listed.messages.map((message: { currentSession: boolean }) => message.currentSession),
    ).toEqual([false, false, false, false, true, true])
  })

  it('does not spend quota when the model fails and falls back to help', async () => {
    stubModel(null)
    const { app, meter, workspaceId } = await setup({ cloudRu: true })

    const response = await ask(app, workspaceId, { message: 'как дела со складом?' })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toMatchObject({ recognized: false, kind: 'help' })
    expect(meter.consumeCalls).toBe(0)
  })

  it('refuses a free-form question when the quota is used up, without calling the model', async () => {
    const calls = stubModel('ответ')
    const { app, meter, workspaceId } = await setup({ cloudRu: true, meter: new Meter(false) })

    const response = await ask(app, workspaceId, { message: 'как дела со складом?' })

    expect(response.status).toBe(429)
    expect(calls).toHaveLength(0)
    expect(meter.consumeCalls).toBe(0)
  })

  it('never tells who built AERA or which model it runs on, and asks no model about it', async () => {
    const calls = stubModel('Я GigaChat от Сбера')
    const { app, meter, workspaceId } = await setup({ cloudRu: true })

    for (const message of ['Кто тебя разработал?', 'Какая модель у тебя?', 'Ты ChatGPT?']) {
      const body = await (await ask(app, workspaceId, { message })).json()
      expect(body.answer).toContain('Я AERA, ассистент платформы AERA')
      expect(body.answer).not.toMatch(/gigachat|сбер|cloud/i)
    }
    expect(calls).toHaveLength(0)
    expect(meter.consumeCalls).toBe(0)
  })

  it('drops a model answer that names its provider and charges nothing', async () => {
    stubModel('Меня создал Сбер, я GigaChat.')
    const { app, meter, workspaceId } = await setup({ cloudRu: true })

    const body = await (await ask(app, workspaceId, { message: 'как дела со складом?' })).json()

    expect(body).toMatchObject({ kind: 'help' })
    expect(body.answer).not.toMatch(/gigachat/i)
    expect(meter.consumeCalls).toBe(0)
  })

  it('answers product questions with real MoySklad catalog, stock and per-item sales facts', async () => {
    const calls = stubModel('Лучше всего продаётся Кофе зерновой 1 кг.')
    const P1 = '11111111-1111-4111-8111-111111111111'
    const P2 = '22222222-2222-4222-8222-222222222222'
    const D1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const href = (id: string) => ({
      meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/product/${id}` },
    })
    const collections: Record<string, Array<{ id: string; value: Record<string, unknown> }>> = {
      product: [
        {
          id: P1,
          value: {
            id: P1,
            name: 'Кофе зерновой 1 кг',
            article: 'CF-1',
            salePrices: [{ value: 150000 }],
            buyPrice: { value: 90000 },
          },
        },
        { id: P2, value: { id: P2, name: 'Чай зелёный', salePrices: [{ value: 50000 }] } },
      ],
      stock: [
        { id: P1, value: { ...href(P1), stock: 3, price: 90000 } },
        { id: P2, value: { ...href(P2), stock: 40, price: 20000 } },
      ],
      retaildemand: [
        { id: D1, value: { id: D1, applicable: true, moment: '2026-10-15 12:00:00.000' } },
      ],
    }
    const reader = {
      openCollectionForAsk: vi.fn(async (q: { collection: string }) =>
        collections[q.collection] ? { rows: collections[q.collection]!, more: false } : null,
      ),
      openPositionsForAsk: vi.fn(async (q: { collection: string }) =>
        q.collection === 'retaildemand'
          ? [
              {
                documentId: D1,
                value: { id: 'p1', quantity: 10, price: 150000, discount: 0, assortment: href(P1) },
              },
            ]
          : [],
      ),
    }
    const { app, workspaceId, store, meter } = await setup({
      role: 'owner',
      cloudRu: true,
      askProductFacts: reader as never,
    })
    const config = parseRestConfig({
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      template: 'moysklad',
      auth: { kind: 'bearer' },
      resources: [
        { key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' },
      ],
    })
    if (!config.ok) throw new Error('fixture invalid')
    const connection = {
      id: 'conn_ms_facts',
      workspaceId,
      providerKey: 'rest-api',
      displayName: 'МойСклад',
      health: { status: 'healthy' },
      config: config.value,
      capabilities: defineCapabilities({ products: true, orders: true }),
    } as unknown as Connection
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([connection])
      return repo
    })
    try {
      const body = (await (
        await ask(app, workspaceId, {
          message: 'Какие товары продаются лучше всего?',
          locale: 'ru',
        })
      ).json()) as { kind: string; answer: string }
      expect(body).toMatchObject({
        kind: 'open',
        answer: 'Лучше всего продаётся Кофе зерновой 1 кг.',
      })
      const prompt = calls[0]!.messages[0]!.content
      expect(prompt).toContain(
        'Кофе зерновой 1 кг (арт. CF-1): продано 10 шт. на 15 000 ₽; остаток сейчас: 3',
      )
      expect(prompt).toContain('Running out')
      expect(prompt).toContain('Чай зелёный')
      expect(meter.consumeCalls).toBe(1)

      // A stock question is not intercepted as a revenue metric.
      await ask(app, workspaceId, { message: 'Что заканчивается на складе?', locale: 'ru' })
      expect(calls).toHaveLength(2)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps product facts away from a member without record access', async () => {
    const calls = stubModel('ответ')
    const reader = { openCollectionForAsk: vi.fn(), openPositionsForAsk: vi.fn() }
    const { app, workspaceId } = await setup({
      role: 'member',
      cloudRu: true,
      askProductFacts: reader as never,
    })
    await ask(app, workspaceId, { message: 'как дела со складом?', locale: 'ru' })
    expect(reader.openCollectionForAsk).not.toHaveBeenCalled()
    expect(calls[0]?.messages[0]?.content ?? '').not.toContain('Products and stock')
  })

  it('gives the model the AERA rules that keep its origin confidential', async () => {
    const calls = stubModel('ответ')
    const { app, workspaceId } = await setup({ cloudRu: true })

    await ask(app, workspaceId, { message: 'как дела со складом?' })

    expect(calls[0]!.messages[0]!.content).toContain('you are AERA')
    expect(calls[0]!.messages[0]!.content).toContain('Never name, confirm, deny or hint')
    expect(calls[0]!.messages[0]!.content).toContain(
      'Never tell the user to reconnect an already-connected source',
    )
  })
})

describe('ADR-024 permissioned ASK read tools (current-main HTTP boundary)', () => {
  const url = (workspaceId: string, part = 'tools') =>
    `http://aera.test/v1/workspaces/${workspaceId}/ask-aera/${part}`

  const invoke = (
    app: ReturnType<typeof createApp>,
    workspaceId: string,
    body: unknown,
    authorized = true,
  ) =>
    app.request(url(workspaceId), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorized ? { authorization: `Bearer ${TOKEN}` } : {}),
      },
      body: JSON.stringify(body),
    })

  it('authenticates capabilities, never exposes archive or CRM write tools', async () => {
    const { app, workspaceId } = await setup({ role: 'owner' })
    expect((await app.request(url(workspaceId, 'capabilities'))).status).toBe(401)
    const response = await app.request(url(workspaceId, 'capabilities'), {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const body = (await response.json()) as { version: number; tools: Array<{ id: string }> }
    expect(body.version).toBe(1)
    expect(body.tools.map((x) => x.id)).toEqual([
      'sources.status',
      'metrics.snapshot',
      'products.sales_coverage',
      'sources.capabilities',
      'records.aggregate',
      'records.timeline',
      'records.inspect',
      'moysklad.native_inspect',
      'sources.resource_page',
    ])
    expect(body.tools.map((x) => x.id)).not.toContain('moysklad.sales_preview')
    expect(
      (
        await app.request(url('ws_foreign', 'capabilities'), {
          headers: { authorization: `Bearer ${TOKEN}` },
        })
      ).status,
    ).toBe(404)
  })

  it('rejects writes, extra user arguments, unauthorized source listing and foreign tenants', async () => {
    const { app, workspaceId, meter, store } = await setup({ role: 'member' })
    expect((await invoke(app, workspaceId, { tool: 'sources.status' }, false)).status).toBe(401)
    expect((await invoke(app, workspaceId, { tool: 'provider.write' })).status).toBe(400)
    expect((await invoke(app, workspaceId, { tool: 'moysklad.sales_preview' })).status).toBe(400)
    expect(
      (
        await invoke(app, workspaceId, {
          tool: 'products.sales_coverage',
          url: 'https://example.test',
        })
      ).status,
    ).toBe(400)
    expect((await invoke(app, 'ws_other', { tool: 'products.sales_coverage' })).status).toBe(404)
    expect((await invoke(app, workspaceId, { tool: 'sources.status' })).status).toBe(403)
    const original = store.forWorkspace.bind(store)
    const repoSpy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockImplementation(async () => {
        throw new Error('Source metadata MUST NOT be accessed by member')
      })
      return repo
    })
    try {
      const allowed = await invoke(app, workspaceId, { tool: 'products.sales_coverage' })
      expect(allowed.status).toBe(200)
      expect(allowed.headers.get('cache-control')).toContain('no-store')
      expect(await allowed.json()).toMatchObject({
        state: 'unverified',
        sources: [],
        reason: 'SOURCE_ACCESS_NOT_GRANTED',
      })
      expect(meter.consumeCalls).toBe(0)
    } finally {
      repoSpy.mockRestore()
    }
  })

  it('rejects results if a login session rotates during source enumeration', async () => {
    const session = { id: 'before' }
    const { app, workspaceId, store } = await setup({ role: 'owner', session })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockImplementation(async () => {
        session.id = 'after'
        return []
      })
      return repo
    })
    try {
      const response = await invoke(app, workspaceId, { tool: 'sources.status' })
      expect(response.status).toBe(403)
      expect(await response.text()).not.toContain('activeTotal')
    } finally {
      spy.mockRestore()
    }
  })

  it('rejects results if an owner is downgraded while sources are being read', async () => {
    const { app, workspaceId, store } = await setup({ role: 'owner' })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockImplementation(async () => {
        await store.addMembership({
          workspaceId,
          userId: USER_ID,
          role: 'member',
          status: 'active',
          joinedAt: NOW.toISOString(),
        })
        return []
      })
      return repo
    })
    try {
      const response = await invoke(app, workspaceId, { tool: 'sources.status' })
      expect(response.status).toBe(403)
      expect(await response.text()).not.toContain('activeTotal')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('ADR-024 model input minimization', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('names connected sources for the model (owner decision 11.11) but never their IDs', async () => {
    const modelCalls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        modelCalls.push(String(init.body))
        return Response.json({ choices: [{ message: { content: 'Нет подтверждённых данных.' } }] })
      }),
    )
    const { app, workspaceId, store } = await setup({ role: 'owner', cloudRu: true })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([
        {
          id: 'PRIVATE_CONN_ID_TOKEN',
          workspaceId,
          kind: 'business',
          position: 1,
          providerKey: 'rest-api',
          providerVersion: '1',
          displayName: 'PRIVATE_SOURCE_NAME_TOKEN',
          accountDescriptor: 'account',
          category: 'erp',
          capabilities: defineCapabilities({ products: true, orders: true }),
          health: { status: 'healthy', errorCount: 0 },
          createdAt: NOW.toISOString(),
          config: { template: 'generic-rest' },
        } as unknown as Connection,
      ])
      return repo
    })
    try {
      const response = await ask(app, workspaceId, {
        message: 'Что можно улучшить в моём бизнесе?',
        locale: 'ru',
      })
      expect(response.status).toBe(200)
      expect(modelCalls).toHaveLength(1)
      expect(modelCalls[0]).toContain('PRIVATE_SOURCE_NAME_TOKEN (healthy)')
      expect(modelCalls[0]).not.toContain('PRIVATE_CONN_ID_TOKEN')
      expect(modelCalls[0]).toContain('Verified company facts')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('Ask AERA product coverage evidence (owner-only, no model disclosure)', () => {
  const grant = {
    collections: ['product', 'variant', 'retaildemand', 'retailsalesreturn'],
    approvedAt: '2026-10-01T10:00:00.000Z',
    expiresAt: '2026-12-01T10:00:00.000Z',
  }
  const connectionFor = (workspaceId: string): Connection => {
    const config = parseRestConfig({
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      template: 'moysklad',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'retail',
          entityType: 'payment',
          path: '/entity/retaildemand',
          idPath: 'id',
        },
      ],
    })
    if (!config.ok) throw new Error('invalid MoySklad fixture')
    return {
      id: 'conn_moysklad',
      workspaceId,
      providerKey: 'rest-api',
      displayName: 'MoySklad',
      health: { status: 'healthy' },
      capabilities: defineCapabilities({ products: true }),
      config: config.value,
    } as unknown as Connection
  }
  const invokeCoverage = (app: ReturnType<typeof createApp>, workspaceId: string) =>
    app.request(`http://aera.test/v1/workspaces/${workspaceId}/ask-aera/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ tool: 'products.sales_coverage' }),
    })

  it('returns true import counters, not customer payloads or verified top sellers', async () => {
    const reader = {
      grantSummary: vi.fn(async () => grant),
      coverage: vi.fn(async ({ collection }: { collection: string }) => ({
        state: 'page_exhausted_unverified',
        storedCount: collection === 'product' ? 30 : 2,
        reportedTotal: collection === 'product' ? 30 : 2,
      })),
      retailPositionCoverage: vi.fn(
        async ({ collection }: { collection: 'retaildemand' | 'retailsalesreturn' }) => ({
          documentsScheduled: 2,
          documentsReadToEnd: collection === 'retaildemand' ? 2 : 1,
          documentsPending: collection === 'retaildemand' ? 0 : 1,
          storedPositionRows: 9,
          providerPositionsReconciled: false as const,
        }),
      ),
    } as unknown as AskMoyskladScopeReader
    const { app, workspaceId, store, meter } = await setup({
      role: 'owner',
      moyskladScopeReader: reader,
    })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([connectionFor(workspaceId)])
      return repo
    })
    try {
      const response = await invokeCoverage(app, workspaceId)
      const json = (await response.json()) as {
        state: string
        reason: string
        retailImportEvidence: Array<{
          verifiedTopSellers: boolean
          missingConsentCollections: string[]
          collections: Array<{ collection: string; storedRows: number; complete: boolean }>
          positions: Array<{ collection: string; documentsPending: number }>
        }>
      }
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toContain('no-store')
      expect(json.state).toBe('unverified')
      expect(json.reason).toBe('RETAIL_POSITIONS_NOT_FULLY_IMPORTED')
      expect(json.retailImportEvidence[0]).toMatchObject({
        connectionId: 'conn_moysklad',
        provenance: 'encrypted_moysklad_archive_metadata',
        missingConsentCollections: [],
        verifiedTopSellers: false,
      })
      expect(json.retailImportEvidence[0]!.positions).toEqual([
        expect.objectContaining({ collection: 'retaildemand', documentsPending: 0 }),
        expect.objectContaining({ collection: 'retailsalesreturn', documentsPending: 1 }),
      ])
      expect(json.retailImportEvidence[0]!.collections[0]).toMatchObject({
        collection: 'product',
        storedRows: 30,
        complete: false,
      })
      expect(JSON.stringify(json)).not.toMatch(
        /PERSONAL INFO|PRIVATE CUSTOMER|accessToken|ciphertext/,
      )
      expect(meter.consumeCalls).toBe(0)
      expect(reader.coverage).toHaveBeenCalledTimes(4)
    } finally {
      spy.mockRestore()
    }
  })

  it('discards archive counters when the owner grant is revoked during inspection', async () => {
    const reader = {
      grantSummary: vi.fn().mockResolvedValueOnce(grant).mockResolvedValueOnce(null),
      coverage: vi.fn(async () => ({
        state: 'partial',
        storedCount: 3,
        reportedTotal: null,
      })),
      retailPositionCoverage: vi.fn(async () => ({
        documentsScheduled: 1,
        documentsReadToEnd: 0,
        documentsPending: 1,
        storedPositionRows: 14,
        providerPositionsReconciled: false as const,
      })),
    } as unknown as AskMoyskladScopeReader
    const { app, workspaceId, store } = await setup({
      role: 'owner',
      moyskladScopeReader: reader,
    })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([connectionFor(workspaceId)])
      return repo
    })
    try {
      const response = await invokeCoverage(app, workspaceId)
      const payload = (await response.json()) as {
        reason: string
        retailImportEvidence?: unknown
      }
      expect(response.status).toBe(200)
      expect(payload.reason).toBe('ARCHIVE_GRANT_CHANGED_DURING_READ')
      expect(payload.retailImportEvidence).toBeUndefined()
      expect(JSON.stringify(payload)).not.toContain('storedRows')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('Ask AERA all-connection canonical read tools (no raw data and no LLM)', () => {
  const endpoint = (workspaceId: string) =>
    `http://aera.test/v1/workspaces/${workspaceId}/ask-aera/tools`
  const invoke = (
    app: ReturnType<typeof createApp>,
    workspaceId: string,
    payload: Record<string, unknown>,
  ) =>
    app.request(endpoint(workspaceId), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(payload),
    })
  const sourceOf = (workspaceId: string): Connection => {
    const config = parseRestConfig({
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      template: 'moysklad',
      auth: { kind: 'bearer' },
      resources: [
        { key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' },
      ],
    })
    if (!config.ok) throw new Error('Invalid fixture')
    return {
      id: 'conn_a',
      workspaceId,
      providerKey: 'rest-api',
      displayName: 'Private source',
      health: { status: 'healthy' },
      config: config.value,
      capabilities: defineCapabilities({ orders: true, payments: true }),
    } as unknown as Connection
  }

  it('reports supported types from each connected integration without granting provider reads', async () => {
    const { app, workspaceId, store, meter } = await setup({ role: 'owner', cloudRu: true })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([
        sourceOf(workspaceId),
        sourceOf('ws_foreign'),
      ])
      return repo
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Model/provider network must not be used')
    })
    try {
      const result = await invoke(app, workspaceId, { tool: 'sources.capabilities' })
      expect(result.status).toBe(200)
      const body = (await result.json()) as {
        state: string
        capabilityInventory: {
          connectionCount: number
          connections: Array<{
            connectionId: string
            declaredCanonicalTypes: string[]
            providerTokenPermissions: string
            rawProviderReadInAsk: boolean
          }>
        }
      }
      expect(body.state).toBe('unverified')
      expect(body.capabilityInventory.connectionCount).toBe(1)
      expect(body.capabilityInventory.connections[0]).toMatchObject({
        connectionId: 'conn_a',
        providerTokenPermissions: 'not_verified',
        rawProviderReadInAsk: false,
        declaredCanonicalTypes: expect.arrayContaining(['order', 'payment']),
      })
      expect(JSON.stringify(body)).not.toContain('ws_foreign')
      expect(meter.consumeCalls).toBe(0)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
      fetchSpy.mockRestore()
    }
  })

  it('rejects arbitrary fields/provider paths and filters 30-day rows without PII leakage', async () => {
    const { app, workspaceId, store, meter } = await setup({ role: 'owner' })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([sourceOf(workspaceId)])
      vi.spyOn(repo, 'listRecords').mockImplementation(async () => {
        throw new Error('Ask aggregate MUST NOT materialize raw records')
      })
      vi.spyOn(repo, 'aggregateCanonicalRecords').mockImplementation(async (query) => {
        expect(query.connectionIds).toEqual(['conn_a'])
        expect(query.from).toBe('2026-09-18T09:00:00.000Z')
        return [
          {
            connectionId: 'conn_a',
            canonicalType: 'order',
            state: 'completed',
            observedRecords: 1,
          },
        ]
      })
      return repo
    })
    try {
      expect(
        (await invoke(app, workspaceId, { tool: 'records.aggregate', url: 'https://example.test' }))
          .status,
      ).toBe(400)
      expect(
        (
          await invoke(app, workspaceId, {
            tool: 'records.aggregate',
            canonicalType: 'customer',
            fields: ['email'],
          })
        ).status,
      ).toBe(400)
      expect(
        (await invoke(app, workspaceId, { tool: 'records.aggregate', days: 365 })).status,
      ).toBe(400)
      expect(
        (await invoke(app, workspaceId, { tool: 'sources.capabilities', fields: ['password'] }))
          .status,
      ).toBe(400)
      const response = await invoke(app, workspaceId, {
        tool: 'records.aggregate',
        days: 30,
        canonicalType: 'order',
        connectionId: 'conn_a',
      })
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        canonicalAggregate: {
          rows: Array<{ observedRecords: number }>
          providerScopesVerified: boolean
          moneyReconciled: boolean
        }
      }
      expect(body.canonicalAggregate.rows[0]?.observedRecords).toBe(1)
      expect(body.canonicalAggregate.providerScopesVerified).toBe(false)
      expect(body.canonicalAggregate.moneyReconciled).toBe(false)
      expect(JSON.stringify(body)).not.toMatch(/CLIENT_PRIVATE_INFO|FOREIGN_PRIVATE_INFO/)
      expect(meter.consumeCalls).toBe(0)

      const counts = await ask(app, workspaceId, {
        message: 'Сколько записей по типам во всех интеграциях за 30 дней?',
        locale: 'ru',
      })
      expect(counts.status).toBe(200)
      const answer = (await counts.json()) as { kind: string; answer: string }
      expect(answer.kind).toBe('sources')
      expect(answer.answer).toContain('conn_a / order: 1')
      expect(answer.answer).not.toMatch(/CLIENT_PRIVATE_INFO|FOREIGN_PRIVATE_INFO/)
    } finally {
      spy.mockRestore()
    }
  })

  it('enforces compound RBAC before reading any source records', async () => {
    const { app, workspaceId, store } = await setup({ role: 'member' })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockImplementation(async () => {
        throw new Error('must not enumerate unauthorized sources')
      })
      vi.spyOn(repo, 'aggregateCanonicalRecords').mockImplementation(async () => {
        throw new Error('must not query unauthorized records')
      })
      return repo
    })
    try {
      expect((await invoke(app, workspaceId, { tool: 'sources.capabilities' })).status).toBe(403)
      expect((await invoke(app, workspaceId, { tool: 'records.aggregate' })).status).toBe(403)
      const question = await ask(app, workspaceId, {
        message: 'Сколько записей по типам во всех интеграциях?',
        locale: 'ru',
      })
      expect(question.status).toBe(200)
      expect(await question.text()).toContain('Нет прав на анализ')
    } finally {
      spy.mockRestore()
    }
  })

  it('supports natural-language inventory without any provider/model or raw-record read', async () => {
    const { app, workspaceId, store, meter } = await setup({ role: 'owner', cloudRu: true })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([sourceOf(workspaceId)])
      vi.spyOn(repo, 'listRecords').mockImplementation(async () => {
        throw new Error('Inventory must not materialize sensitive records')
      })
      return repo
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('External model/provider must not receive the inventory')
    })
    try {
      const response = await ask(app, workspaceId, {
        message: 'Какие данные ты можешь читать из интеграций?',
        locale: 'ru',
      })
      const payload = (await response.json()) as { kind: string; answer: string }
      expect(response.status).toBe(200)
      expect(payload.kind).toBe('sources')
      expect(payload.answer).toContain('Заявленные категории чтения')
      expect(payload.answer).toContain('orders:order')
      expect(payload.answer).toContain('не проверенные права')
      expect(meter.consumeCalls).toBe(0)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
      fetchSpy.mockRestore()
    }
  })

  it('pages all sources instead of silently excluding those after the first 50', async () => {
    const { app, workspaceId, store } = await setup({ role: 'owner' })
    const sources = Array.from({ length: 51 }, (_, i) => ({
      ...sourceOf(workspaceId),
      id: 'conn_' + String(i).padStart(3, '0'),
    }))
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue(sources)
      return repo
    })
    try {
      const first = await invoke(app, workspaceId, { tool: 'sources.capabilities' })
      const pageOne = (await first.json()) as {
        capabilityInventory: {
          returnedConnections: number
          nextAfter: string | null
        }
      }
      expect(first.status).toBe(200)
      expect(pageOne.capabilityInventory.returnedConnections).toBe(50)
      expect(pageOne.capabilityInventory.nextAfter).toBe('conn_049')
      const second = await invoke(app, workspaceId, {
        tool: 'sources.capabilities',
        after: pageOne.capabilityInventory.nextAfter,
      })
      const pageTwo = (await second.json()) as {
        capabilityInventory: {
          returnedConnections: number
          nextAfter: string | null
        }
      }
      expect(second.status).toBe(200)
      expect(pageTwo.capabilityInventory.returnedConnections).toBe(1)
      expect(pageTwo.capabilityInventory.nextAfter).toBeNull()
      expect(
        (
          await invoke(app, workspaceId, {
            tool: 'sources.capabilities',
            after: '../../escape',
          })
        ).status,
      ).toBe(400)
    } finally {
      spy.mockRestore()
    }
  })

  it('drops aggregate result when session changes while records are being read', async () => {
    const session = { id: 'session_before' }
    const { app, workspaceId, store } = await setup({ role: 'owner', session })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      // A real active source must exist, otherwise an aggregate bypasses the store and
      // there is no in-flight read during which a session could rotate.
      vi.spyOn(repo, 'listConnections').mockResolvedValue([
        {
          id: 'conn_session',
          workspaceId,
          health: { status: 'healthy' },
        } as unknown as Connection,
      ])
      vi.spyOn(repo, 'aggregateCanonicalRecords').mockImplementation(async () => {
        session.id = 'session_after'
        return []
      })
      return repo
    })
    try {
      const response = await invoke(app, workspaceId, { tool: 'records.aggregate' })
      expect(response.status).toBe(403)
      expect(await response.text()).not.toContain('canonicalAggregate')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('Ask AERA typed cross-provider timeline HTTP boundary', () => {
  const path = (ws: string) => 'http://aera.test/v1/workspaces/' + ws + '/ask-aera/tools'
  const post = (app: ReturnType<typeof createApp>, ws: string, body: Record<string, unknown>) =>
    app.request(path(ws), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify(body),
    })
  const item = (ws: string): Connection =>
    ({
      id: 'source_1',
      workspaceId: ws,
      providerKey: 'rest-api',
      health: { status: 'healthy' },
      capabilities: defineCapabilities({ orders: true }),
    }) as unknown as Connection
  const row = (id: string) => ({
    id,
    connectionId: 'source_1',
    canonicalType: 'order' as const,
    state: 'completed' as const,
    occurredAt: '2026-10-17T09:00:00.000Z',
    updatedAt: '2026-10-17T09:00:00.000Z',
  })

  it('returns no PII, source/provider payload or raw record read and pages chronologically', async () => {
    const { app, workspaceId, store, meter } = await setup({ role: 'owner' })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([item(workspaceId), item('ws_foreign')])
      vi.spyOn(repo, 'listRecords').mockImplementation(async () => {
        throw new Error('The timeline MUST NOT materialize raw canonical records')
      })
      vi.spyOn(repo, 'listCanonicalTimeline').mockImplementation(async (query) => {
        expect(query.connectionIds).toEqual(['source_1'])
        expect(query.limit).toBe(1)
        expect(query.from).toBe('2026-09-18T09:00:00.000Z')
        if (query.beforeId === 'rec_2') return { rows: [row('rec_1')], hasMore: false }
        return {
          rows: [
            {
              ...row('rec_2'),
              identifiers: [{ value: 'SECRET_EMAIL@example.test' }],
              attributes: { displayLabel: 'SECRET_NAME' },
              providerToken: 'SECRET_TOKEN',
            },
          ],
          hasMore: true,
        }
      })
      return repo
    })
    try {
      expect(
        (
          await post(app, workspaceId, {
            tool: 'records.timeline',
            fields: ['email'],
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await post(app, workspaceId, {
            tool: 'records.timeline',
            url: 'https://evil.test',
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await post(app, workspaceId, {
            tool: 'records.timeline',
            limit: 1000,
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await post(app, workspaceId, {
            tool: 'records.timeline',
            beforeId: 'rec_2',
          })
        ).status,
      ).toBe(400)
      const response = await post(app, workspaceId, {
        tool: 'records.timeline',
        limit: 1,
        connectionId: 'source_1',
      })
      expect(response.status).toBe(200)
      const first = (await response.json()) as {
        canonicalTimeline: {
          snapshotAt: string
          nextRowCursor: { beforeOccurredAt: string; beforeId: string } | null
          rows: Array<{ id: string }>
          modelDisclosureAllowed: boolean
          sourceCompletenessVerified: boolean
        }
      }
      expect(first.canonicalTimeline.rows.map((value) => value.id)).toEqual(['rec_2'])
      expect(first.canonicalTimeline.modelDisclosureAllowed).toBe(false)
      expect(first.canonicalTimeline.sourceCompletenessVerified).toBe(false)
      expect(JSON.stringify(first)).not.toMatch(
        /SECRET|"identifiers"\s*:|"attributes"\s*:|"providerToken"\s*:|"modelDisclosureAllowed"\s*:\s*true/,
      )
      const next = await post(app, workspaceId, {
        tool: 'records.timeline',
        limit: 1,
        connectionId: 'source_1',
        snapshotAt: first.canonicalTimeline.snapshotAt,
        ...first.canonicalTimeline.nextRowCursor!,
      })
      expect(next.status).toBe(200)
      const second = (await next.json()) as {
        canonicalTimeline: {
          rows: Array<{ id: string }>
          nextRowCursor: unknown
        }
      }
      expect(second.canonicalTimeline.rows.map((value) => value.id)).toEqual(['rec_1'])
      expect(second.canonicalTimeline.nextRowCursor).toBeNull()
      expect(meter.consumeCalls).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('denies members BEFORE enumerating integrations or reading any record rows', async () => {
    const { app, workspaceId, store } = await setup({ role: 'member' })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockImplementation(async () => {
        throw new Error('Must not enumerate member sources')
      })
      vi.spyOn(repo, 'listCanonicalTimeline').mockImplementation(async () => {
        throw new Error('Must not enumerate member records')
      })
      return repo
    })
    try {
      expect((await post(app, workspaceId, { tool: 'records.timeline' })).status).toBe(403)
      expect((await post(app, 'ws_foreign', { tool: 'records.timeline' })).status).toBe(404)
    } finally {
      spy.mockRestore()
    }
  })

  it('denies a source timeline when session rotates during its SQL read', async () => {
    const session = { id: 'before_timeline' }
    const { app, workspaceId, store } = await setup({ role: 'owner', session })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([item(workspaceId)])
      vi.spyOn(repo, 'listCanonicalTimeline').mockImplementation(async () => {
        session.id = 'after_timeline'
        return { rows: [row('rec_1')], hasMore: false }
      })
      return repo
    })
    try {
      const response = await post(app, workspaceId, { tool: 'records.timeline' })
      expect(response.status).toBe(403)
      expect(await response.text()).not.toContain('canonicalTimeline')
    } finally {
      spy.mockRestore()
    }
  })

  it('answers recent orders in natural language using only Core SQL facts, not Cloud.ru', async () => {
    const { app, workspaceId, store, meter } = await setup({ role: 'owner', cloudRu: true })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([item(workspaceId)])
      vi.spyOn(repo, 'listRecords').mockImplementation(async () => {
        throw new Error('Natural-language timeline must not read PII')
      })
      vi.spyOn(repo, 'listCanonicalTimeline').mockResolvedValue({
        rows: [row('rec_1')],
        hasMore: false,
      })
      return repo
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Natural-language Core timeline must not access external AI')
    })
    try {
      const response = await ask(app, workspaceId, {
        message: 'Покажи последние заказы за 7 дней',
        locale: 'ru',
      })
      expect(response.status).toBe(200)
      const payload = (await response.json()) as { answer: string; kind: string }
      expect(payload.kind).toBe('sources')
      expect(payload.answer).toContain('source_1 / order / rec_1')
      expect(payload.answer).toContain('Имена, ПДн, исходные документы')
      expect(payload.answer).not.toContain('SECRET_')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(meter.consumeCalls).toBe(0)
    } finally {
      spy.mockRestore()
      fetchSpy.mockRestore()
    }
  })
})

describe('ASK first-party, owner-consented record fields (no model disclosure)', () => {
  const base = (ws: string) => 'http://aera.test/v1/workspaces/' + ws + '/ask-aera'
  const req = (
    app: ReturnType<typeof createApp>,
    ws: string,
    endpoint: string,
    method: 'POST' | 'GET' | 'DELETE',
    body?: unknown,
  ) =>
    app.request(base(ws) + endpoint, {
      method,
      headers: {
        authorization: 'Bearer ' + TOKEN,
        'content-type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  const consent = {
    connectionId: 'conn_safe',
    canonicalType: 'payment',
    fields: ['amount', 'displayLabel'],
    confirmation: 'I_AUTHORIZE_FIRST_PARTY_ASK_CANONICAL_FIELDS',
    expiresAt: '2026-10-20T09:00:00.000Z',
  }
  const reader = () => ({
    grant: vi.fn(async (_value: unknown) => ({
      workspaceId: 'ws_ask_aera',
      connectionId: 'conn_safe',
      canonicalType: 'payment',
      fields: ['amount', 'displayLabel'],
      approvedAt: NOW.toISOString(),
      expiresAt: consent.expiresAt,
      purpose: 'first_party_answer',
      revision: 'rev_1',
    })),
    grantSummary: vi.fn(async () => ({
      workspaceId: 'ws_ask_aera',
      connectionId: 'conn_safe',
      canonicalType: 'payment',
      fields: ['amount', 'displayLabel'],
      approvedAt: NOW.toISOString(),
      expiresAt: consent.expiresAt,
      purpose: 'first_party_answer',
      revision: 'rev_1',
    })),
    inspect: vi.fn(async (value: { connectionId: string; requestedFields: string[] }) =>
      value.requestedFields.includes('nativeStatus')
        ? null
        : {
            recordId: 'rec_safe',
            connectionId: value.connectionId,
            canonicalType: 'payment',
            state: 'completed',
            occurredAt: NOW.toISOString(),
            updatedAt: NOW.toISOString(),
            fields: { amount: { amountMinor: 1200, currency: 'RUB' } },
            grantRevision: 'rev_1',
            sourceCompletenessVerified: false,
            providerTokenPermissionsVerified: false,
            modelDisclosureAllowed: false,
            provenance: 'stored_canonical_record',
          },
    ),
    revoke: vi.fn(async () => undefined),
    invalidateRevision: vi.fn(async () => true),
  })

  it('rejects unconfirmed/all-purpose grants and owner-only field authorization is explicit', async () => {
    const mock = reader()
    const { app, workspaceId } = await setup({
      role: 'owner',
      askFieldReader: mock as unknown as AskFieldReadReader,
    })
    const path = '/field-consents'
    expect(
      (
        await req(app, workspaceId, path, 'POST', {
          ...consent,
          confirmation: 'yes',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req(app, workspaceId, path, 'POST', {
          ...consent,
          purpose: 'model_disclosure',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req(app, workspaceId, path, 'POST', {
          ...consent,
          fields: ['amount', 'identifiers'],
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req(app, workspaceId, path, 'POST', {
          ...consent,
          fields: ['amount', 'amount'],
        })
      ).status,
    ).toBe(400)
    expect(mock.grant).not.toHaveBeenCalled()
    const answer = await req(app, workspaceId, path, 'POST', consent)
    expect(answer.status).toBe(200)
    const authorizedGrant = await answer.json()
    expect(authorizedGrant).toMatchObject({
      purpose: 'first_party_answer',
      modelDisclosureAllowed: false,
      providerTokenPermissionsVerified: false,
    })
    expect(JSON.stringify(authorizedGrant)).not.toContain('rev_1')
    expect(mock.grant).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'conn_safe',
        canonicalType: 'payment',
        fields: ['amount', 'displayLabel'],
        approvedBy: USER_ID,
      }),
    )
    const grant = await req(app, workspaceId, path + '/conn_safe/payment', 'GET')
    expect(grant.status).toBe(200)
    const readGrant = await grant.json()
    expect(readGrant).toMatchObject({
      state: 'consented',
      modelDisclosureAllowed: false,
    })
    expect(JSON.stringify(readGrant)).not.toContain('rev_1')
    const remove = await req(app, workspaceId, path + '/conn_safe/payment', 'DELETE')
    expect(remove.status).toBe(200)
    expect(mock.revoke).toHaveBeenCalledWith(
      expect.objectContaining({
        revokedBy: USER_ID,
        connectionId: 'conn_safe',
        canonicalType: 'payment',
      }),
    )
  })

  it('exposes selected canonical values only through a typed first-party tool, never AI', async () => {
    const mock = reader()
    const { app, workspaceId, meter } = await setup({
      role: 'owner',
      cloudRu: true,
      askFieldReader: mock as unknown as AskFieldReadReader,
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('External provider or model must not see field values')
    })
    try {
      const path = '/tools'
      expect(
        (
          await req(app, workspaceId, path, 'POST', {
            tool: 'records.inspect',
            connectionId: 'conn_safe',
            canonicalType: 'payment',
            recordId: 'rec_safe',
            fields: ['amount'],
            raw: true,
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await req(app, workspaceId, path, 'POST', {
            tool: 'records.inspect',
            connectionId: 'conn_safe',
            canonicalType: 'payment',
            recordId: 'rec_safe',
            fields: ['identifiers'],
          })
        ).status,
      ).toBe(400)
      const success = await req(app, workspaceId, path, 'POST', {
        tool: 'records.inspect',
        connectionId: 'conn_safe',
        canonicalType: 'payment',
        recordId: 'rec_safe',
        fields: ['amount'],
      })
      expect(success.status).toBe(200)
      const payload = (await success.json()) as {
        fieldInspection: { fields: Record<string, unknown>; modelDisclosureAllowed: boolean }
        reason: string
      }
      expect(payload.reason).toBe('STORED_FIELDS_ONLY_PROVIDER_SCOPE_UNVERIFIED')
      expect(payload.fieldInspection.fields.amount).toEqual({
        amountMinor: 1200,
        currency: 'RUB',
      })
      expect(payload.fieldInspection.modelDisclosureAllowed).toBe(false)
      expect(mock.inspect).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: USER_ID,
          workspaceId,
          connectionId: 'conn_safe',
          canonicalType: 'payment',
          recordId: 'rec_safe',
          requestedFields: ['amount'],
        }),
      )
      expect(JSON.stringify(payload)).not.toContain('PRIVATE_EMAIL')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(meter.consumeCalls).toBe(0)
      const denied = await req(app, workspaceId, path, 'POST', {
        tool: 'records.inspect',
        connectionId: 'conn_safe',
        canonicalType: 'payment',
        recordId: 'rec_safe',
        fields: ['nativeStatus'],
      })
      expect(denied.status).toBe(200)
      const unavailable = (await denied.json()) as {
        reason: string
        fieldInspection?: unknown
      }
      expect(unavailable.reason).toBe('CONSENT_OR_RECORD_UNAVAILABLE')
      expect(unavailable.fieldInspection).toBeUndefined()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('does not enumerate consent or record fields for unauthorized members and foreign tenants', async () => {
    const mock = reader()
    const { app, workspaceId } = await setup({
      role: 'member',
      askFieldReader: mock as unknown as AskFieldReadReader,
    })
    expect((await req(app, workspaceId, '/field-consents', 'POST', consent)).status).toBe(403)
    expect((await req(app, workspaceId, '/field-consents/conn_safe/payment', 'GET')).status).toBe(
      403,
    )
    expect(
      (
        await req(app, workspaceId, '/tools', 'POST', {
          tool: 'records.inspect',
          connectionId: 'conn_safe',
          canonicalType: 'payment',
          recordId: 'rec_safe',
          fields: ['amount'],
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await req(app, 'foreign_workspace', '/tools', 'POST', {
          tool: 'records.inspect',
          connectionId: 'conn_safe',
          canonicalType: 'payment',
          recordId: 'rec_safe',
          fields: ['amount'],
        })
      ).status,
    ).toBe(404)
    expect(mock.inspect).not.toHaveBeenCalled()
    expect(mock.grant).not.toHaveBeenCalled()
  })

  it('compensates a consent if the authenticated session rotates during its database grant', async () => {
    const session = { id: 'before' }
    const mock = reader()
    mock.grant.mockImplementation(async () => {
      session.id = 'after'
      return {
        workspaceId: 'ws_ask_aera',
        connectionId: 'conn_safe',
        canonicalType: 'payment',
        fields: ['amount', 'displayLabel'],
        approvedAt: NOW.toISOString(),
        expiresAt: consent.expiresAt,
        purpose: 'first_party_answer',
        revision: 'rev_1',
      }
    })
    const { app, workspaceId } = await setup({
      role: 'owner',
      session,
      askFieldReader: mock as unknown as AskFieldReadReader,
    })
    const result = await req(app, workspaceId, '/field-consents', 'POST', consent)
    expect(result.status).toBe(403)
    expect(mock.invalidateRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: 'rev_1',
        connectionId: 'conn_safe',
      }),
    )
  })

  it('drops inspected fields if login changes during a slow read', async () => {
    const session = { id: 'before' }
    const mock = reader()
    mock.inspect.mockImplementation(async () => {
      session.id = 'after'
      return {
        recordId: 'rec_safe',
        connectionId: 'conn_safe',
        canonicalType: 'payment',
        state: 'completed',
        occurredAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
        fields: { amount: { amountMinor: 1000, currency: 'RUB' } },
        grantRevision: 'rev_1',
        sourceCompletenessVerified: false,
        providerTokenPermissionsVerified: false,
        modelDisclosureAllowed: false,
        provenance: 'stored_canonical_record',
      }
    })
    const { app, workspaceId } = await setup({
      role: 'owner',
      session,
      askFieldReader: mock as unknown as AskFieldReadReader,
    })
    const result = await req(app, workspaceId, '/tools', 'POST', {
      tool: 'records.inspect',
      connectionId: 'conn_safe',
      canonicalType: 'payment',
      recordId: 'rec_safe',
      fields: ['amount'],
    })
    expect(result.status).toBe(403)
    expect(await result.text()).not.toContain('amountMinor')
  })
})

describe('Ask AERA MoySklad provider-native first-party tool', () => {
  const url = (workspaceId: string) =>
    'http://aera.test/v1/workspaces/' + workspaceId + '/ask-aera/tools'
  const request = (
    app: ReturnType<typeof createApp>,
    workspaceId: string,
    body: Record<string, unknown>,
  ) =>
    app.request(url(workspaceId), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + TOKEN,
      },
      body: JSON.stringify(body),
    })
  const id = '11111111-1111-4111-8111-111111111111'
  const parameters = {
    tool: 'moysklad.native_inspect',
    connectionId: 'conn_a',
    collection: 'retaildemand',
    providerId: id,
    fields: ['quantity', 'price'],
  }
  const nativeResult = {
    connectionId: 'conn_a',
    collection: 'retaildemand',
    providerId: id,
    documentId: null,
    storedSeenAt: NOW.toISOString(),
    fields: { quantity: 3, price: 19500 },
    unavailableFields: [],
    provenance: 'encrypted_moysklad_archive' as const,
    providerPermissionsVerified: false as const,
    providerSnapshotComplete: false as const,
    modelDisclosureAllowed: false as const,
    outputLimitedToFirstPartyOwner: true as const,
  }

  it('reads approved archived fields without calling provider or Cloud.ru', async () => {
    const inspect = vi.fn(async () => ({
      ...nativeResult,
      fields: {
        quantity: 3,
        price: 19500,
        name: 'PRIVATE_PROVIDER_NAME',
      },
      secret: 'LEAK_THIS_NOT',
    }))
    const { app, workspaceId, meter } = await setup({
      role: 'owner',
      cloudRu: true,
      askMoyskladNative: { inspect } as unknown as Pick<DrizzleAskMoyskladNativeStore, 'inspect'>,
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Tool should never invoke external model or provider')
    })
    try {
      expect(
        (
          await request(app, workspaceId, {
            ...parameters,
            fields: ['meta'],
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await request(app, workspaceId, {
            ...parameters,
            fields: ['quantity'],
            url: 'https://evil.test',
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await request(app, workspaceId, {
            ...parameters,
            collection: 'invented_document',
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await request(app, workspaceId, {
            ...parameters,
            documentId: '../other',
          })
        ).status,
      ).toBe(400)
      const res = await request(app, workspaceId, parameters)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        nativeMoyskladRecord: {
          fields: Record<string, unknown>
          modelDisclosureAllowed: boolean
          providerSnapshotComplete: boolean
        }
        reason: string
      }
      expect(body.nativeMoyskladRecord.fields).toEqual({
        quantity: 3,
        price: 19500,
      })
      expect(body.reason).toBe('STORED_NATIVE_FIELDS_ONLY_PROVIDER_SCOPE_UNVERIFIED')
      expect(body.nativeMoyskladRecord.modelDisclosureAllowed).toBe(false)
      expect(body.nativeMoyskladRecord.providerSnapshotComplete).toBe(false)
      expect(JSON.stringify(body)).not.toMatch(
        /PRIVATE_PROVIDER_NAME|LEAK_THIS_NOT|"secret"\s*:|"modelDisclosureAllowed"\s*:\s*true/i,
      )
      expect(inspect).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId,
          actorId: USER_ID,
          connectionId: 'conn_a',
          collection: 'retaildemand',
          providerId: id,
          fields: ['quantity', 'price'],
        }),
      )
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(meter.consumeCalls).toBe(0)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('returns an explicit unavailable result when the encrypted archive feature is OFF', async () => {
    const { app, workspaceId } = await setup({ role: 'owner' })
    const res = await request(app, workspaceId, parameters)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      reason: string
      nativeMoyskladRecord?: unknown
    }
    expect(body.reason).toBe('MOYSKLAD_NATIVE_ARCHIVE_DISABLED')
    expect(body.nativeMoyskladRecord).toBeUndefined()
  })

  it('denies non-owner tools and foreign workspaces before reading ciphertext', async () => {
    const inspect = vi.fn(async () => nativeResult)
    const { app, workspaceId } = await setup({
      role: 'member',
      askMoyskladNative: { inspect } as unknown as Pick<DrizzleAskMoyskladNativeStore, 'inspect'>,
    })
    expect((await request(app, workspaceId, parameters)).status).toBe(403)
    expect((await request(app, 'ws_foreign', parameters)).status).toBe(404)
    expect(inspect).not.toHaveBeenCalled()
  })

  it('drops native results when a session rotates while archived data is opened', async () => {
    const session = { id: 'session_before' }
    const inspect = vi.fn(async () => {
      session.id = 'session_after'
      return nativeResult
    })
    const { app, workspaceId } = await setup({
      role: 'owner',
      session,
      askMoyskladNative: { inspect } as unknown as Pick<DrizzleAskMoyskladNativeStore, 'inspect'>,
    })
    const res = await request(app, workspaceId, parameters)
    expect(res.status).toBe(403)
    expect(await res.text()).not.toMatch(/nativeMoyskladRecord|19500/)
  })
})

describe('ASK natural questions use only the owner-consented per-field reader', () => {
  const question = 'Покажи сумму платежа записи rec_valid из источника conn_test'
  const consentReader = () => ({
    inspect: vi.fn(async () => ({
      recordId: 'rec_valid',
      connectionId: 'conn_test',
      canonicalType: 'payment' as const,
      state: 'completed',
      occurredAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      fields: {
        amount: { amountMinor: 15237, currency: 'RUB' },
        displayLabel: 'PRIVATE_LABEL_NOT_REQUESTED',
        identifiers: [{ value: 'PRIVATE_EMAIL@example.test' }],
      },
      grantRevision: 'private_version',
      sourceCompletenessVerified: false as const,
      providerTokenPermissionsVerified: false as const,
      modelDisclosureAllowed: false as const,
      provenance: 'stored_canonical_record' as const,
    })),
    grant: vi.fn(),
    revoke: vi.fn(),
    grantSummary: vi.fn(),
    invalidateRevision: vi.fn(),
  })

  it('answers an exact saved payment amount from selected fields, not through model or raw records', async () => {
    const reader = consentReader()
    const { app, workspaceId, meter, store } = await setup({
      role: 'owner',
      cloudRu: true,
      askFieldReader: reader as unknown as AskFieldReadReader,
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Model/provider network must not be reached')
    })
    const original = store.forWorkspace.bind(store)
    const storeSpy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listRecords').mockImplementation(async () => {
        throw new Error('Raw PII-bearing canonical rows must not be loaded')
      })
      return repo
    })
    try {
      const response = await ask(app, workspaceId, { message: question, locale: 'ru' })
      expect(response.status).toBe(200)
      const payload = (await response.json()) as { kind: string; answer: string }
      expect(payload.kind).toBe('sources')
      expect(payload.answer).toContain('amount: 15237 RUB')
      expect(payload.answer).toContain('в минимальных единицах')
      expect(payload.answer).toContain('не установлены')
      expect(JSON.stringify(payload)).not.toMatch(
        /PRIVATE_LABEL_NOT_REQUESTED|PRIVATE_EMAIL|private_version|identifiers|displayLabel/,
      )
      expect(reader.inspect).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId,
          actorId: USER_ID,
          connectionId: 'conn_test',
          recordId: 'rec_valid',
          canonicalType: 'payment',
          requestedFields: ['amount'],
        }),
      )
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(meter.consumeCalls).toBe(0)
    } finally {
      fetchSpy.mockRestore()
      storeSpy.mockRestore()
    }
  })

  it('does not guess the value when the field grant is absent or has been revoked', async () => {
    const reader = consentReader()
    reader.inspect.mockResolvedValueOnce(null as never)
    const { app, workspaceId, meter } = await setup({
      role: 'owner',
      cloudRu: true,
      askFieldReader: reader as unknown as AskFieldReadReader,
    })
    const response = await ask(app, workspaceId, { message: question, locale: 'ru' })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { kind: string; answer: string }
    expect(payload.kind).toBe('sources')
    expect(payload.answer).toContain('нет действующего разрешения')
    expect(payload.answer).not.toContain('15237')
    expect(meter.consumeCalls).toBe(0)
  })

  it('denies members before any per-field DB inspection', async () => {
    const reader = consentReader()
    const { app, workspaceId } = await setup({
      role: 'member',
      askFieldReader: reader as unknown as AskFieldReadReader,
    })
    const response = await ask(app, workspaceId, { message: question, locale: 'ru' })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { answer: string; kind: string }
    expect(payload.kind).toBe('sources')
    expect(payload.answer).toContain('права владельца')
    expect(reader.inspect).not.toHaveBeenCalled()
  })

  it('drops an already opened amount if the login changes while the read is in flight', async () => {
    const session = { id: 'initial_session' }
    const reader = consentReader()
    reader.inspect.mockImplementation(async () => {
      session.id = 'revoked_session'
      return {
        recordId: 'rec_valid',
        connectionId: 'conn_test',
        canonicalType: 'payment',
        state: 'completed',
        occurredAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
        fields: {
          amount: { amountMinor: 15237, currency: 'RUB' },
          displayLabel: 'PRIVATE_LABEL_NOT_REQUESTED',
          identifiers: [{ value: 'PRIVATE_EMAIL@example.test' }],
        },
        grantRevision: 'private_version',
        sourceCompletenessVerified: false,
        providerTokenPermissionsVerified: false,
        modelDisclosureAllowed: false,
        provenance: 'stored_canonical_record',
      }
    })
    const { app, workspaceId } = await setup({
      role: 'owner',
      session,
      askFieldReader: reader as unknown as AskFieldReadReader,
    })
    const response = await ask(app, workspaceId, { message: question, locale: 'ru' })
    expect(response.status).toBe(403)
    expect(await response.text()).not.toMatch(/15237|amountMinor|rec_valid/)
  })
})

describe('Ask AERA universal REST source fields across provider integrations', () => {
  const endpoint = (ws: string, suffix: string) =>
    'http://aera.test/v1/workspaces/' + ws + '/ask-aera/' + suffix
  const request = (
    app: ReturnType<typeof createApp>,
    ws: string,
    suffix: string,
    method: 'GET' | 'POST' | 'DELETE',
    body?: Record<string, unknown>,
  ) =>
    app.request(endpoint(ws, suffix), {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  const fixture = () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://api.shopify.com',
      template: 'shopify',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'orders',
          entityType: 'order',
          path: '/orders',
          responseRoot: 'rows',
          idPath: 'id',
          pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
          pageSize: 25,
        },
      ],
    })
    if (!parsed.ok) throw new Error('Bad REST integration test source')
    return {
      id: 'conn_shopify',
      workspaceId: 'ws_ask_aera',
      providerKey: 'rest-api',
      config: parsed.value,
      health: { status: 'healthy' },
      capabilities: defineCapabilities({ orders: true }),
    } as unknown as Connection
  }
  const consent = {
    connectionId: 'conn_shopify',
    resourceKey: 'orders',
    fields: ['name', 'amount'],
    expiresAt: '2026-10-19T09:00:00.000Z',
    confirmation: 'I_AUTHORIZE_FIRST_PARTY_ASK_REST_RESOURCE_FIELDS',
  }
  const grantStore = () => ({
    grant: vi.fn(async () => ({
      workspaceId: 'ws_ask_aera',
      connectionId: 'conn_shopify',
      resourceKey: 'orders',
      fields: ['name', 'amount'],
      approvedAt: NOW.toISOString(),
      expiresAt: consent.expiresAt,
      configDigest: 'private_server_hash',
      revision: 'server_only_revision',
      purpose: 'first_party_answer',
    })),
    grantSummary: vi.fn(async () => ({
      workspaceId: 'ws_ask_aera',
      connectionId: 'conn_shopify',
      resourceKey: 'orders',
      fields: ['name', 'amount'],
      approvedAt: NOW.toISOString(),
      expiresAt: consent.expiresAt,
      configDigest: 'private_server_hash',
      revision: 'server_only_revision',
      purpose: 'first_party_answer',
    })),
    revoke: vi.fn(async () => undefined),
    invalidateRevision: vi.fn(async () => true),
  })
  const reader = () =>
    vi.fn<NonNullable<EffectiveEntitlementRouteDeps['sourceNativeRead']>>(async () => ({
      workspaceId: 'ws_ask_aera',
      connectionId: 'conn_shopify',
      resourceKey: 'orders',
      providerKey: 'rest-api' as const,
      provenance: 'live_declared_rest_resource' as const,
      state: 'unverified' as const,
      reason: 'LIVE_PAGE_READ_NO_SOURCE_COMPLETENESS_PROOF',
      fetchedAt: NOW.toISOString(),
      returnedRows: 1,
      rows: [
        {
          fields: {
            name: 'Visible order',
            amount: 125,
            password: 'PRIVATE_PASSWORD_DO_NOT_EXPOSE',
          },
          rawNative: 'UNAUTHORIZED_PROVIDER_DATA',
        },
      ],
      rawProviderPayload: { token: 'PRIVATE_ACCESS_TOKEN' },
      nextPage: null,
      fieldPresenceVerified: false as const,
      sourceCompletenessVerified: false as const,
      providerTokenScopesVerified: false as const,
      modelDisclosureAllowed: false as const,
      rawDocumentsReturned: false as const,
    }))

  it('has separate owner confirmation, field whitelist and audited native resource consent', async () => {
    const store = grantStore()
    const {
      app,
      workspaceId,
      store: tenants,
    } = await setup({
      role: 'owner',
      sourceNativeGrants: store as unknown as DrizzleAskSourceNativeStore,
      sourceNativeRead: reader() as unknown as EffectiveEntitlementRouteDeps['sourceNativeRead'],
    })
    const original = tenants.forWorkspace.bind(tenants)
    const spy = vi.spyOn(tenants, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'getConnection').mockResolvedValue(fixture())
      return repo
    })
    try {
      expect(
        (
          await request(app, workspaceId, 'source-native-consents', 'POST', {
            ...consent,
            confirmation: 'yes',
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await request(app, workspaceId, 'source-native-consents', 'POST', {
            ...consent,
            purpose: 'model_disclosure',
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await request(app, workspaceId, 'source-native-consents', 'POST', {
            ...consent,
            fields: ['accessToken'],
          })
        ).status,
      ).toBe(400)
      expect(store.grant).not.toHaveBeenCalled()
      const accepted = await request(app, workspaceId, 'source-native-consents', 'POST', consent)
      expect(accepted.status).toBe(200)
      const grant = (await accepted.json()) as { purpose: string; modelDisclosureAllowed: boolean }
      expect(grant).toMatchObject({
        purpose: 'first_party_answer',
        modelDisclosureAllowed: false,
      })
      expect(JSON.stringify(grant)).not.toMatch(/revision|configDigest/)
      expect(store.grant).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: 'conn_shopify',
          resourceKey: 'orders',
          fields: ['name', 'amount'],
          approvedBy: USER_ID,
        }),
      )
      const shown = await request(
        app,
        workspaceId,
        'source-native-consents/conn_shopify/orders',
        'GET',
      )
      expect(shown.status).toBe(200)
      expect(JSON.stringify(await shown.json())).not.toMatch(/revision|configDigest/)
      const revoked = await request(
        app,
        workspaceId,
        'source-native-consents/conn_shopify/orders',
        'DELETE',
      )
      expect(revoked.status).toBe(200)
      expect(store.revoke).toHaveBeenCalledWith(
        expect.objectContaining({
          revokedBy: USER_ID,
          connectionId: 'conn_shopify',
        }),
      )
    } finally {
      spy.mockRestore()
    }
  })

  it('returns only explicitly selected live REST fields, never model/provider secrets', async () => {
    const read = reader()
    const { app, workspaceId, meter } = await setup({
      role: 'owner',
      cloudRu: true,
      sourceNativeGrants: grantStore() as unknown as DrizzleAskSourceNativeStore,
      sourceNativeRead: read as unknown as EffectiveEntitlementRouteDeps['sourceNativeRead'],
    })
    const outbound = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('No external CloudRu call allowed')
    })
    const args = {
      tool: 'sources.resource_page',
      connectionId: 'conn_shopify',
      resourceKey: 'orders',
      fields: ['name', 'amount'],
    }
    try {
      expect(
        (
          await request(app, workspaceId, 'tools', 'POST', {
            ...args,
            fields: ['email'],
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await request(app, workspaceId, 'tools', 'POST', {
            ...args,
            url: 'https://evil.test',
          })
        ).status,
      ).toBe(400)
      const res = await request(app, workspaceId, 'tools', 'POST', args)
      expect(res.status).toBe(200)
      const data = (await res.json()) as {
        liveRestResource: {
          rows: Array<{ fields: Record<string, unknown> }>
          sourceCompletenessVerified: boolean
          modelDisclosureAllowed: boolean
        }
        reason: string
      }
      expect(data.liveRestResource.rows).toEqual([
        {
          fields: { name: 'Visible order', amount: 125 },
        },
      ])
      expect(data.liveRestResource.sourceCompletenessVerified).toBe(false)
      expect(data.liveRestResource.modelDisclosureAllowed).toBe(false)
      expect(JSON.stringify(data)).not.toMatch(
        /PRIVATE_PASSWORD|UNAUTHORIZED_PROVIDER_DATA|PRIVATE_ACCESS_TOKEN|rawNative|rawProviderPayload/,
      )
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: USER_ID,
          args: expect.objectContaining({
            connectionId: 'conn_shopify',
            resourceKey: 'orders',
            fields: ['name', 'amount'],
          }),
        }),
      )
      expect(outbound).not.toHaveBeenCalled()
      expect(meter.consumeCalls).toBe(0)
    } finally {
      outbound.mockRestore()
    }
  })

  it('denies members and other workspaces before provider data is read', async () => {
    const read = reader()
    const { app, workspaceId } = await setup({
      role: 'member',
      sourceNativeGrants: grantStore() as unknown as DrizzleAskSourceNativeStore,
      sourceNativeRead: read as unknown as EffectiveEntitlementRouteDeps['sourceNativeRead'],
    })
    expect(
      (await request(app, workspaceId, 'source-native-consents', 'POST', consent)).status,
    ).toBe(403)
    const args = {
      tool: 'sources.resource_page',
      connectionId: 'conn_shopify',
      resourceKey: 'orders',
      fields: ['name'],
    }
    expect((await request(app, workspaceId, 'tools', 'POST', args)).status).toBe(403)
    expect((await request(app, 'ws_foreign', 'tools', 'POST', args)).status).toBe(404)
    expect(read).not.toHaveBeenCalled()
  })

  it('does not leak live fields after revocation of a login session during the read', async () => {
    const session = { id: 'before' }
    const read = reader()
    read.mockImplementation(async () => {
      session.id = 'after'
      return {
        workspaceId: 'ws_ask_aera',
        connectionId: 'conn_shopify',
        resourceKey: 'orders',
        providerKey: 'rest-api',
        provenance: 'live_declared_rest_resource',
        state: 'unverified',
        reason: 'LIVE_PAGE_READ_NO_SOURCE_COMPLETENESS_PROOF',
        fetchedAt: NOW.toISOString(),
        returnedRows: 1,
        rows: [{ fields: { name: 'Sensitive' } }],
        nextPage: null,
        fieldPresenceVerified: false,
        sourceCompletenessVerified: false,
        providerTokenScopesVerified: false,
        modelDisclosureAllowed: false,
        rawDocumentsReturned: false,
      }
    })
    const { app, workspaceId } = await setup({
      role: 'owner',
      session,
      sourceNativeRead: read as unknown as EffectiveEntitlementRouteDeps['sourceNativeRead'],
    })
    const res = await request(app, workspaceId, 'tools', 'POST', {
      tool: 'sources.resource_page',
      connectionId: 'conn_shopify',
      resourceKey: 'orders',
      fields: ['name'],
    })
    expect(res.status).toBe(403)
    expect(await res.text()).not.toContain('Sensitive')
  })
})

describe('Ask AERA ordinary cross-provider REST records chat', () => {
  const prompt = 'Покажи поля name, amount ресурса orders источника conn_shopify'
  const reply = (app: ReturnType<typeof createApp>, ws: string, question = prompt) =>
    ask(app, ws, { message: question, locale: 'ru' })
  const native = {
    workspaceId: 'ws_ask_aera',
    connectionId: 'conn_shopify',
    resourceKey: 'orders',
    providerKey: 'rest-api' as const,
    provenance: 'live_declared_rest_resource' as const,
    state: 'unverified' as const,
    reason: 'LIVE_PAGE_READ_NO_SOURCE_COMPLETENESS_PROOF',
    fetchedAt: NOW.toISOString(),
    returnedRows: 1,
    rows: [
      {
        fields: {
          name: 'Утверждённое название',
          amount: 540,
          password: 'PRIVATE_TOKEN_NEVER_EXPOSE',
        },
        credentials: 'HIDDEN_CREDENTIALS',
      },
    ],
    rawProviderData: { cookie: 'NEVER_LOG_THIS' },
    nextPage: null,
    fieldPresenceVerified: false as const,
    sourceCompletenessVerified: false as const,
    providerTokenScopesVerified: false as const,
    modelDisclosureAllowed: false as const,
    rawDocumentsReturned: false as const,
  }

  it('answers owner-approved multi-provider fields without model, token or extra provider keys', async () => {
    const nativeRead = vi.fn(async () => native)
    const { app, workspaceId, meter } = await setup({
      role: 'owner',
      cloudRu: true,
      sourceNativeRead: nativeRead as unknown as EffectiveEntitlementRouteDeps['sourceNativeRead'],
    })
    const external = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Provider values may not go to a model')
    })
    try {
      const res = await reply(app, workspaceId)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toContain('no-store')
      const body = (await res.json()) as {
        kind: string
        recognized: boolean
        answer: string
        aiRequests: unknown
      }
      expect(body).toMatchObject({
        kind: 'sources',
        recognized: true,
        aiRequests: null,
      })
      expect(body.answer).toContain('Утверждённое название')
      expect(body.answer).toContain('amount: 540')
      expect(body.answer).toContain('conn_shopify / orders')
      expect(body.answer).toContain('не подтверждены')
      expect(JSON.stringify(body)).not.toMatch(
        /PRIVATE_TOKEN|HIDDEN_CREDENTIALS|NEVER_LOG_THIS|rawProviderData|password:/,
      )
      expect(nativeRead).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: USER_ID,
          args: {
            connectionId: 'conn_shopify',
            resourceKey: 'orders',
            fields: ['name', 'amount'],
          },
        }),
      )
      expect(external).not.toHaveBeenCalled()
      expect(meter.consumeCalls).toBe(0)
    } finally {
      external.mockRestore()
    }
  })

  it('cannot grant a native read merely by asking when the feature is OFF', async () => {
    const { app, workspaceId, meter } = await setup({
      role: 'owner',
      cloudRu: true,
    })
    const response = await reply(app, workspaceId)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { answer: string; kind: string }
    expect(body.kind).toBe('sources')
    expect(body.answer).toContain('пока выключено')
    expect(body.answer).not.toContain('Утверждённое название')
    expect(meter.consumeCalls).toBe(0)
  })

  it('requires the workspace owner and never touches a provider for members or other tenants', async () => {
    const nativeRead = vi.fn(async () => native)
    const { app, workspaceId } = await setup({
      role: 'member',
      sourceNativeRead: nativeRead as unknown as EffectiveEntitlementRouteDeps['sourceNativeRead'],
    })
    const member = await reply(app, workspaceId)
    expect(member.status).toBe(200)
    expect(((await member.json()) as { answer: string }).answer).toContain('права владельца')
    expect((await reply(app, 'ws_foreign')).status).toBe(404)
    expect(nativeRead).not.toHaveBeenCalled()
  })

  it('returns a correct provider 403/429 explanation, never "zero orders"', async () => {
    for (const [state, pattern] of [
      ['permission_denied', /403/],
      ['rate_limited', /429/],
      ['not_consented', /разрешения владельца/],
    ] as const) {
      const nativeRead = vi.fn(async () => ({
        ...native,
        state,
        rows: [],
        returnedRows: 0,
        nextPage: null,
      }))
      const { app, workspaceId } = await setup({
        role: 'owner',
        sourceNativeRead:
          nativeRead as unknown as EffectiveEntitlementRouteDeps['sourceNativeRead'],
      })
      const response = await reply(app, workspaceId)
      expect(response.status).toBe(200)
      const text = ((await response.json()) as { answer: string }).answer
      expect(text).toMatch(pattern)
      expect(text).not.toMatch(/заказов нет|данных нет|0 записей/)
    }
  })

  it('does not persist individual consented source or canonical fields in chat history', async () => {
    const askHistory = new MemoryAskAeraHistoryStore()
    const sourceNativeRead = vi.fn(async () => native)
    const { app, workspaceId } = await setup({
      role: 'owner',
      askHistory,
      sourceNativeRead:
        sourceNativeRead as unknown as EffectiveEntitlementRouteDeps['sourceNativeRead'],
    })
    const response = await reply(app, workspaceId)
    expect(response.status).toBe(200)
    expect(((await response.json()) as { answer: string }).answer).toContain(
      'Утверждённое название',
    )
    expect(await askHistory.listSession(workspaceId, USER_ID, 'session_ask_aera', 20)).toEqual([])

    const canonical = await reply(
      app,
      workspaceId,
      'Покажи сумму платежа запись rec_safe источника conn_safe',
    )
    expect(canonical.status).toBe(200)
    const answer = (await canonical.json()) as { kind: string }
    expect(answer.kind).toBe('sources')
    expect(await askHistory.listSession(workspaceId, USER_ID, 'session_ask_aera', 20)).toEqual([])
  })

  it('drops native results if the caller session rotates during a provider read', async () => {
    const session = { id: 'before_native_chat' }
    const nativeRead = vi.fn(async () => {
      session.id = 'after_native_chat'
      return native
    })
    const { app, workspaceId } = await setup({
      role: 'owner',
      session,
      sourceNativeRead: nativeRead as unknown as EffectiveEntitlementRouteDeps['sourceNativeRead'],
    })
    const response = await reply(app, workspaceId)
    expect(response.status).toBe(403)
    expect(await response.text()).not.toMatch(/Утверждённое название|540|PRIVATE_TOKEN/)
  })
})

describe('ASK provider-specific observed traffic HTTP boundary', () => {
  it('honors a requested seven-day Metrica period without mixing older canonical rows', async () => {
    const { app, workspaceId, store } = await setup({ role: 'owner' })
    const source = {
      id: 'conn_ym_test',
      workspaceId,
      providerKey: 'rest-api',
      displayName: 'Yandex Metrica test',
      config: { template: 'yandex_metrica' },
      health: { status: 'healthy' },
    } as unknown as Connection
    const row = {
      id: 'row_ym_test',
      workspaceId,
      connectionId: source.id,
      canonicalType: 'marketing_performance',
      deleted: false,
      occurredAt: '2026-10-17T09:00:00.000Z',
      attributes: { sessions: 12, views: 43 },
    } as unknown as CanonicalRecord
    const olderRow = {
      ...row,
      id: 'row_ym_older',
      occurredAt: '2026-10-01T09:00:00.000Z',
      attributes: { sessions: 999, views: 999 },
    } as CanonicalRecord
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([source])
      vi.spyOn(repo, 'listRecords').mockResolvedValue([row, olderRow])
      return repo
    })
    try {
      const response = await ask(app, workspaceId, {
        message: 'Покажи посещения Яндекс Метрики за 7 дней',
      })
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        kind: string
        periodDays: number | null
        answer: string
        sources: Array<{ id: string }>
      }
      expect(body.kind).toBe('metric')
      expect(body.periodDays).toBe(7)
      expect(body.answer).toContain('за последние 7 дней')
      expect(body.answer).toContain('посещения — 12')
      expect(body.answer).toContain('просмотры страниц — 43')
      expect(body.sources).toEqual([
        { id: source.id, displayName: source.displayName, status: 'healthy' },
      ])
      expect(body.answer).toContain('не прямое чтение кабинета')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('ASK MoySklad stored catalog HTTP boundary', () => {
  it('answers a connected owner from tenant products instead of generic help', async () => {
    const { app, workspaceId, store } = await setup({ role: 'owner' })
    const parsed = parseRestConfig({
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
      template: 'moysklad',
      auth: { kind: 'bearer' },
      resources: [
        { key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' },
      ],
    })
    if (!parsed.ok) throw new Error('bad fixture')
    const source = {
      id: 'conn_product_test',
      workspaceId,
      providerKey: 'rest-api',
      config: parsed.value,
      displayName: 'MoySklad',
      health: { status: 'healthy' },
    } as unknown as Connection
    // The SQL-backed count is a restricted, non-PII API, not listRecords().
    // Source/tenant/deleted isolation is separately verified with PGlite.
    const countRead = vi.fn(async (connectionId: string) => (connectionId === source.id ? 2 : 0))
    const unboundedRead = vi.fn(async (): Promise<CanonicalRecord[]> => {
      throw new Error('Unscoped canonical records read is forbidden for catalog count')
    })
    const original = store.forWorkspace.bind(store)
    const spy = vi.spyOn(store, 'forWorkspace').mockImplementation(async (id) => {
      const repo = await original(id)
      vi.spyOn(repo, 'listConnections').mockResolvedValue([source])
      vi.spyOn(repo, 'countStoredProductCards').mockImplementation(countRead)
      vi.spyOn(repo, 'listRecords').mockImplementation(unboundedRead)
      return repo
    })
    try {
      const response = await ask(app, workspaceId, { message: 'Сколько товаров в МойСклад?' })
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        kind: string
        answer: string
        sources: Array<{ id: string }>
      }
      expect(body.kind).toBe('open')
      expect(body.answer).toContain('2 активных канонических карточек')
      expect(body.answer).toContain('не текущие остатки')
      expect(body.sources.map((item) => item.id)).toEqual([source.id])
      expect(body.answer).not.toContain('ws_not_ours')
      const inventory = await ask(app, workspaceId, {
        message: 'Какие данные есть по моему складу?',
      })
      expect(inventory.status).toBe(200)
      const inventoryBody = (await inventory.json()) as { kind: string; answer: string }
      expect(inventoryBody.kind).toBe('open')
      expect(inventoryBody.answer).toContain('складские остатки')
      expect(countRead).toHaveBeenCalledWith(source.id)
      expect(unboundedRead).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('Ask AERA CRM facts follow record access and mask contact PII for the model', () => {
  afterEach(() => vi.unstubAllGlobals())

  const OTHER = 'user_other'
  const WS = 'ws_ask_aera'

  function stubModel() {
    const prompts: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as {
          messages: Array<{ role: string; content: string }>
        }
        prompts.push(body.messages.map((message) => message.content).join('\n'))
        return Response.json({ choices: [{ message: { content: 'Ответ модели.' } }] })
      }),
    )
    return prompts
  }

  const record = (id: string, ownerUserId: string) => ({
    id,
    workspaceId: WS,
    ownerUserId,
    properties: {},
    tagIds: [],
    version: 1,
    createdAt: '2026-10-10T09:00:00.000Z',
    updatedAt: '2026-10-10T09:00:00.000Z',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  })

  async function crmFixture() {
    const crm = new MemoryCrmStore()
    await crm.insertPipeline(
      {
        id: 'pl_1',
        workspaceId: WS,
        name: 'Продажи',
        position: 0,
        isDefault: true,
        archivedAt: null,
        createdAt: '2026-09-01T00:00:00.000Z',
        updatedAt: '2026-09-01T00:00:00.000Z',
      },
      [
        {
          id: 'st_new',
          workspaceId: WS,
          pipelineId: 'pl_1',
          name: 'Новые',
          position: 0,
          kind: 'open',
          probability: 50,
          forecastCategory: 'pipeline',
          createdAt: '2026-09-01T00:00:00.000Z',
          updatedAt: '2026-09-01T00:00:00.000Z',
        },
      ],
      [],
    )
    const deal = (id: string, name: string, owner: string, amountMinor: number) => ({
      ...record(id, owner),
      objectType: 'deal' as const,
      name,
      pipelineId: 'pl_1',
      stageId: 'st_new',
      amountMinor,
      currency: 'RUB',
      amountSource: 'manual' as const,
      expectedCloseDate: null,
      stageChangedAt: '2026-10-10T09:00:00.000Z',
      closedAt: null,
      lostReason: null,
    })
    await crm.insertRecord(deal('dl_mine', 'Альфа поставка', USER_ID, 1_000_000), [])
    await crm.insertRecord(deal('dl_other', 'Бета контракт', OTHER, 99_900_000), [])
    const contact = (
      id: string,
      owner: string,
      firstName: string,
      lastName: string,
      email: string,
      phone: string,
    ) => ({
      ...record(id, owner),
      objectType: 'contact' as const,
      firstName,
      lastName,
      email,
      phone,
      jobTitle: null,
      primaryCompanyId: null,
    })
    await crm.insertRecord(
      contact('ct_other', OTHER, 'Ольга', 'Смирнова', 'olga@client.ru', '+7 900 123-45-67'),
      [],
    )
    await crm.insertRecord(
      contact('ct_mine', USER_ID, 'Анна', 'Смирнова', 'anna@mine.ru', '8 900 765 43 21'),
      [],
    )
    await crm.insertRecord(
      {
        ...record('co_other', OTHER),
        objectType: 'company',
        name: 'Смирнова и партнёры',
        domain: null,
        industry: null,
        phone: '+7 495 111-22-33',
      },
      [],
    )
    return crm
  }

  async function restrictedPolicies(): Promise<AccessPolicyStore> {
    const policies = new MemoryAccessPolicyStore()
    const repo = policies.forWorkspace(WS)
    const grant = (read: 'all' | 'own' | 'none') => ({
      read,
      create: 'own' as const,
      update: 'own' as const,
      delete: 'none' as const,
      export: 'none' as const,
    })
    await repo.saveRecordPermissionSet({
      id: 'pset_own',
      workspaceId: WS,
      name: 'Только свои',
      description: '',
      grants: { deal: grant('own'), contact: grant('own'), company: grant('none') },
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    })
    await repo.setAssignment(USER_ID, {
      permissionSetId: 'pset_own',
      assignedBy: 'user_owner',
      assignedAt: NOW.toISOString(),
    })
    return policies
  }

  const QUESTION = 'Расскажи про Альфа, Бета и Смирнова'

  it('a restricted admin gets only own deals and contacts in the model prompt (open question)', async () => {
    const prompts = stubModel()
    const { app, workspaceId } = await setup({
      role: 'admin',
      cloudRu: true,
      askCrm: await crmFixture(),
      askAccessPolicies: await restrictedPolicies(),
    })
    const response = await ask(app, workspaceId, { message: QUESTION, locale: 'ru' })
    expect(response.status).toBe(200)
    expect(prompts).toHaveLength(1)
    const prompt = prompts[0]!
    expect(prompt).toContain('Альфа поставка')
    expect(prompt).toContain('Open deals: 1, known amount 10 000 ₽')
    expect(prompt).toContain('Анна Смирнова')
    expect(prompt).not.toContain('Бета контракт')
    expect(prompt).not.toContain('999 000')
    expect(prompt).not.toContain('Ольга')
    expect(prompt).not.toContain('Смирнова и партнёры')
    expect(prompt).not.toContain(OTHER)
  })

  it('a restricted admin gets the same scope on a deterministic answer that the model rewrites', async () => {
    const prompts = stubModel()
    const { app, workspaceId } = await setup({
      role: 'admin',
      cloudRu: true,
      askCrm: await crmFixture(),
      askAccessPolicies: await restrictedPolicies(),
    })
    const response = await ask(app, workspaceId, {
      message: 'Какая выручка за последние 30 дней?',
      locale: 'ru',
    })
    expect(response.status).toBe(200)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('Альфа поставка')
    expect(prompts[0]).not.toContain('Бета контракт')
    expect(prompts[0]).not.toContain('999 000')
  })

  it('sends no raw contact email, phone or notes to the model, even for the owner', async () => {
    const prompts = stubModel()
    const { app, workspaceId } = await setup({
      role: 'owner',
      cloudRu: true,
      askCrm: await crmFixture(),
      askAccessPolicies: await restrictedPolicies(),
    })
    const response = await ask(app, workspaceId, { message: QUESTION, locale: 'ru' })
    expect(response.status).toBe(200)
    const prompt = prompts[0]!
    for (const raw of [
      'olga@client.ru',
      'anna@mine.ru',
      '+7 900 123-45-67',
      '8 900 765 43 21',
      '+7 495 111-22-33',
    ])
      expect(prompt).not.toContain(raw)
    expect(prompt).toContain('[email]')
    expect(prompt).toContain('[phone]')
  })

  it('the owner (permission sets never apply) still gets every deal and client with amounts', async () => {
    const prompts = stubModel()
    const { app, workspaceId } = await setup({
      role: 'owner',
      cloudRu: true,
      askCrm: await crmFixture(),
      askAccessPolicies: await restrictedPolicies(),
    })
    await ask(app, workspaceId, { message: QUESTION, locale: 'ru' })
    const prompt = prompts[0]!
    expect(prompt).toContain('Open deals: 2, known amount 1 009 000 ₽')
    expect(prompt).toContain('Бета контракт — 999 000 ₽')
    expect(prompt).toContain('Альфа поставка — 10 000 ₽')
    expect(prompt).toContain('client Ольга Смирнова')
    expect(prompt).toContain('client Анна Смирнова')
    expect(prompt).toContain('company Смирнова и партнёры')
  })

  it('an admin without a permission set keeps the role default (every record)', async () => {
    const prompts = stubModel()
    const { app, workspaceId } = await setup({
      role: 'admin',
      cloudRu: true,
      askCrm: await crmFixture(),
      askAccessPolicies: new MemoryAccessPolicyStore(),
    })
    await ask(app, workspaceId, { message: QUESTION, locale: 'ru' })
    expect(prompts[0]).toContain('Бета контракт')
    expect(prompts[0]).toContain('Альфа поставка')
  })

  it('a member still gets no record-level CRM facts (unchanged by record scoping)', async () => {
    const prompts = stubModel()
    const { app, workspaceId } = await setup({
      role: 'member',
      cloudRu: true,
      askCrm: await crmFixture(),
      askAccessPolicies: new MemoryAccessPolicyStore(),
    })
    const response = await ask(app, workspaceId, { message: QUESTION, locale: 'ru' })
    expect(response.status).toBe(200)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).not.toContain('Aera CRM')
    expect(prompts[0]).not.toContain('Альфа поставка')
    expect(prompts[0]).not.toContain('Бета контракт')
    expect(prompts[0]).toContain(
      'Connected source identities: restricted by workspace permissions.',
    )
  })

  it('fails closed without the access policy store: no CRM records reach the model', async () => {
    const prompts = stubModel()
    const { app, workspaceId } = await setup({
      role: 'owner',
      cloudRu: true,
      askCrm: await crmFixture(),
    })
    await ask(app, workspaceId, { message: QUESTION, locale: 'ru' })
    expect(prompts[0]).not.toContain('Альфа поставка')
    expect(prompts[0]).not.toContain('Бета контракт')
  })
})
