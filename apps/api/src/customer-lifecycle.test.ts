import type { AuthService } from '@aera/auth'
import { MVP_ENTITLEMENTS, type Workspace, type WorkspaceRole } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it } from 'vitest'
import { createApp } from './app'

const NOW = '2026-10-22T12:00:00.000Z'
const KEY = '11111111-1111-4111-8111-111111111111'

function workspace(id: string): Workspace {
  return {
    id,
    name: id,
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
}

function appFor(store: MemoryTenantStore, userId: string) {
  const auth = {
    resolveAccess: async () => ({ userId, sessionId: 'session' }),
    store: { getUser: async () => undefined },
  } as unknown as AuthService
  return createApp({
    runtime: { store } as unknown as IntegrationRuntime,
    auth,
    trackingSites: new Map(),
    corsOrigins: [],
    now: () => new Date(NOW),
  })
}

async function seed(role: WorkspaceRole, userId = 'user_1') {
  const store = new MemoryTenantStore()
  await store.createOwnedWorkspace(workspace('ws_1'), 'owner_1')
  if (userId !== 'owner_1') {
    await store.addMembership({
      workspaceId: 'ws_1',
      userId,
      role,
      status: 'active',
      joinedAt: NOW,
    })
  }
  return { store, app: appFor(store, userId) }
}

function call(app: ReturnType<typeof createApp>, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('authorization', 'Bearer test')
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  return app.request(`http://aera.test/v1${path}`, { ...init, headers })
}

describe('customer lifecycle API', () => {
  it('returns an empty catalog the store actually read, not an invented unavailable module', async () => {
    const { app } = await seed('owner', 'owner_1')
    const response = await call(app, '/workspaces/ws_1/customer-lifecycle?area=marketing')
    expect(response.status).toBe(200)
    const body = (await response.json()) as { records: unknown[]; stale: boolean }
    expect(body.records).toEqual([])
    expect(body.stale).toBe(false)
  })

  it('builds segment membership from stored attributes', async () => {
    const { app } = await seed('admin')
    await call(app, '/workspaces/ws_1/customer-lifecycle/subjects', {
      method: 'POST',
      body: JSON.stringify({ displayName: 'Pro', attributes: { plan: 'pro' } }),
    })
    await call(app, '/workspaces/ws_1/customer-lifecycle/subjects', {
      method: 'POST',
      body: JSON.stringify({ displayName: 'Free', attributes: { plan: 'free' } }),
    })
    const created = await call(app, '/workspaces/ws_1/customer-lifecycle/segments', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Pro',
        mode: 'dynamic',
        rules: { op: 'eq', field: 'plan', value: 'pro' },
      }),
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as { members: Array<{ subjectId: string }> }
    expect(body.members).toHaveLength(1)
  })

  it('evaluates dynamic segment counts without changing stored membership or audit on GET', async () => {
    const { store, app } = await seed('member')
    const repo = await store.forWorkspace('ws_1')
    await repo.customerLifecycle.saveSubject({
      id: 'subject_1',
      displayName: 'Pro',
      attributes: { plan: 'pro' },
      updatedAt: NOW,
    })
    await repo.customerLifecycle.saveSegment({
      id: 'segment_1',
      name: 'Pro',
      mode: 'dynamic',
      rules: { op: 'eq', field: 'plan', value: 'pro' },
      updatedAt: NOW,
    })
    const stored = await repo.customerLifecycle.listMembers('segment_1')
    const audit = await repo.listAudit()
    const response = await call(
      app,
      '/workspaces/ws_1/customer-lifecycle?area=marketing&section=segment',
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as { records: Array<{ metrics: { matched: number } }> }
    expect(body.records[0]?.metrics.matched).toBe(1)
    expect(await repo.customerLifecycle.listMembers('segment_1')).toEqual(stored)
    expect(await repo.listAudit()).toEqual(audit)
    await repo.customerLifecycle.saveSubject({
      id: 'subject_1',
      displayName: 'Free',
      attributes: { plan: 'free' },
      updatedAt: NOW,
    })
    const refreshed = await call(
      app,
      '/workspaces/ws_1/customer-lifecycle?area=marketing&section=segment',
    )
    expect(
      ((await refreshed.json()) as { records: Array<{ metrics: { matched: number } }> }).records[0]
        ?.metrics.matched,
    ).toBe(0)
    expect(await repo.customerLifecycle.listMembers('segment_1')).toEqual(stored)
  })

  it('does not read subject attributes when a non-segment section is requested', async () => {
    const { store, app } = await seed('member')
    const original = store.forWorkspace.bind(store)
    const repo = await original('ws_1')
    repo.customerLifecycle.listSubjects = async () => {
      throw new Error('Unexpected subject scan')
    }
    store.forWorkspace = async (id) => (id === 'ws_1' ? repo : original(id))
    const response = await call(
      app,
      '/workspaces/ws_1/customer-lifecycle?area=marketing&section=campaign',
    )
    expect(response.status).toBe(200)
  })

  it('queues a marketing email and does not call it sent', async () => {
    const { app } = await seed('owner', 'owner_1')
    const draft = await call(app, '/workspaces/ws_1/customer-lifecycle/resources', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'marketing_email',
        name: 'October',
        body: 'Hello {{first_name}}',
        tokens: ['first_name'],
      }),
    })
    expect(draft.status).toBe(201)
    const resource = (await draft.json()) as {
      id: string
      metrics: { sentCount: null; spentMinor: null }
    }
    expect(resource.metrics.sentCount).toBeNull()
    expect(resource.metrics.spentMinor).toBeNull()
    const sent = await call(app, '/workspaces/ws_1/customer-lifecycle/actions', {
      method: 'POST',
      headers: { 'idempotency-key': KEY },
      body: JSON.stringify({
        action: 'marketing_email.send',
        resourceId: resource.id,
        confirmation: 'SEND',
      }),
    })
    expect(sent.status).toBe(202)
    const effect = (await sent.json()) as {
      ok: boolean
      status: string
      sent: boolean
      auditEvent: { id: string } | null
    }
    expect(effect.ok).toBe(true)
    expect(effect.status).toBe('queued')
    expect(effect.sent).toBe(false)
    expect(effect.auditEvent?.id).toBeTruthy()
    const again = await call(app, '/workspaces/ws_1/customer-lifecycle/actions', {
      method: 'POST',
      headers: { 'idempotency-key': KEY },
      body: JSON.stringify({
        action: 'marketing_email.send',
        resourceId: resource.id,
        confirmation: 'SEND',
      }),
    })
    const replay = (await again.json()) as { auditEvent: { id: string } }
    expect(replay.auditEvent.id).toBe(effect.auditEvent?.id)
  })

  it('refuses a member and a missing confirmation', async () => {
    const owner = await seed('owner', 'owner_1')
    const draft = await call(owner.app, '/workspaces/ws_1/customer-lifecycle/resources', {
      method: 'POST',
      body: JSON.stringify({ kind: 'marketing_email', name: 'October' }),
    })
    const resource = (await draft.json()) as { id: string }
    const member = appFor(owner.store, 'member_1')
    await owner.store.addMembership({
      workspaceId: 'ws_1',
      userId: 'member_1',
      role: 'member',
      status: 'active',
      joinedAt: NOW,
    })
    const denied = await call(member, '/workspaces/ws_1/customer-lifecycle/actions', {
      method: 'POST',
      headers: { 'idempotency-key': '22222222-2222-4222-8222-222222222222' },
      body: JSON.stringify({
        action: 'marketing_email.send',
        resourceId: resource.id,
        confirmation: 'SEND',
      }),
    })
    expect(denied.status).toBe(403)
    const unconfirmed = await call(owner.app, '/workspaces/ws_1/customer-lifecycle/actions', {
      method: 'POST',
      headers: { 'idempotency-key': '33333333-3333-4333-8333-333333333333' },
      body: JSON.stringify({
        action: 'marketing_email.send',
        resourceId: resource.id,
        confirmation: 'NO',
      }),
    })
    expect(unconfirmed.status).toBe(400)
  })

  it('does not mark ad spend and rejects a coerced CSAT', async () => {
    const { app } = await seed('admin')
    const audience = await call(app, '/workspaces/ws_1/customer-lifecycle/resources', {
      method: 'POST',
      body: JSON.stringify({ kind: 'ads_audience', name: 'Lookalike' }),
    })
    const resource = (await audience.json()) as { id: string; status: string }
    expect(resource.status).toBe('not_configured')
    const spend = await call(app, '/workspaces/ws_1/customer-lifecycle/actions', {
      method: 'POST',
      headers: { 'idempotency-key': '44444444-4444-4444-8444-444444444444' },
      body: JSON.stringify({
        action: 'ads.audience_sync',
        resourceId: resource.id,
        confirmation: 'SPEND',
      }),
    })
    const body = (await spend.json()) as { status: string; spendAuthorized: boolean; sent: boolean }
    expect(body.status).toBe('not_configured')
    expect(body.spendAuthorized).toBe(false)
    expect(body.sent).toBe(false)
    const csat = await call(app, '/workspaces/ws_1/customer-lifecycle/feedback', {
      method: 'POST',
      body: JSON.stringify({ kind: 'csat', score: 0 }),
    })
    expect(csat.status).toBe(400)
    const indexAsAnswer = await call(app, '/workspaces/ws_1/customer-lifecycle/feedback', {
      method: 'POST',
      body: JSON.stringify({ kind: 'nps', score: -100 }),
    })
    expect(indexAsAnswer.status).toBe(400)
    expect(((await indexAsAnswer.json()) as { error: { code: string } }).error.code).toBe(
      'OUT_OF_RANGE',
    )
    const answer = await call(app, '/workspaces/ws_1/customer-lifecycle/feedback', {
      method: 'POST',
      body: JSON.stringify({ kind: 'nps', score: 10 }),
    })
    expect(answer.status).toBe(201)
    expect(((await answer.json()) as { score: number }).score).toBe(10)
    const analytics = await call(app, '/workspaces/ws_1/customer-lifecycle/analytics')
    const figures = (await analytics.json()) as {
      service: {
        csat: { value: null; ids: string[] }
        nps: { value: number | null; ids: string[] }
      }
    }
    expect(figures.service.csat.value).toBeNull()
    expect(figures.service.csat.ids).toEqual([])
    expect(figures.service.nps.value).toBe(100)
    expect(figures.service.nps.ids).toHaveLength(1)
  })

  it('scopes the customer portal to the granting workspace', async () => {
    const { store, app } = await seed('owner', 'owner_1')
    await store.createOwnedWorkspace(workspace('ws_2'), 'owner_1')
    await call(app, '/workspaces/ws_1/customer-lifecycle/resources', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'article',
        name: 'Hours',
        body: 'We answer on weekdays.',
        publishState: 'published',
      }),
    })
    const repo2 = await store.forWorkspace('ws_2')
    await repo2.customerLifecycle.saveResource({
      id: 'res_other',
      kind: 'article',
      name: 'Secret',
      status: 'draft',
      updatedAt: NOW,
      formId: null,
      parentId: null,
      variantKey: null,
      goal: null,
      budgetMinor: null,
      currency: null,
      channel: null,
      skill: null,
      capacity: null,
      durationSeconds: null,
      body: 'other workspace',
      tokens: null,
      assets: null,
      periodStart: null,
      periodEnd: null,
      coverageBps: null,
      source: null,
      publishState: 'published',
    })
    const grant = await call(app, '/workspaces/ws_1/customer-lifecycle/portal-grants', {
      method: 'POST',
      body: JSON.stringify({ customerId: 'cust_1' }),
    })
    const token = ((await grant.json()) as { token: string }).token
    const portal = await app.request(`http://aera.test/v1/portal/${token}/articles`)
    expect(portal.status).toBe(200)
    const articles = (await portal.json()) as { articles: Array<{ name: string }> }
    expect(articles.articles.map((article) => article.name)).toEqual(['Hours'])
  })
})
