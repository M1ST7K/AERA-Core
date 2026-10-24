import type { AuthService } from '@aera/auth'
import { MemoryCrmStore, type CrmStore } from '@aera/db'
import { MVP_ENTITLEMENTS, type Workspace, type WorkspaceRole, type CrmContact } from '@aera/domain'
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

function appFor(store: MemoryTenantStore, userId: string, contacts?: Pick<CrmStore, 'getRecords'>) {
  const auth = {
    resolveAccess: async () => ({ userId, sessionId: 'session' }),
    store: { getUser: async () => undefined },
  } as unknown as AuthService
  return createApp({
    runtime: { store } as unknown as IntegrationRuntime,
    auth,
    ...(contacts ? { marketingContacts: contacts } : {}),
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
  const crm = new MemoryCrmStore()
  await crm.insertRecord(contact('ct_1', 'ws_1', 'acceptance@example.invalid'), [])
  await crm.insertRecord(contact('ct_2', 'ws_1', null), [])
  return { store, crm, app: appFor(store, userId, crm) }
}

function contact(id: string, workspaceId: string, email: string | null): CrmContact {
  return {
    id,
    workspaceId,
    objectType: 'contact',
    firstName: 'Synthetic',
    lastName: null,
    email,
    phone: null,
    jobTitle: null,
    primaryCompanyId: null,
    ownerUserId: null,
    properties: {},
    tagIds: [],
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  }
}

async function audience(
  app: ReturnType<typeof createApp>,
  resourceId: string,
  contactIds = ['ct_1'],
) {
  return call(app, `/workspaces/ws_1/customer-lifecycle/resources/${resourceId}/audience`, {
    method: 'POST',
    body: JSON.stringify({ type: 'crm_contacts', contactIds }),
  })
}
async function draftEmail(app: ReturnType<typeof createApp>) {
  const response = await call(app, '/workspaces/ws_1/customer-lifecycle/resources', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'marketing_email',
      name: 'Synthetic acceptance',
      body: 'Disposable message',
    }),
  })
  expect(response.status).toBe(201)
  return (await response.json()) as { id: string }
}
async function send(
  app: ReturnType<typeof createApp>,
  resourceId: string,
  key = KEY,
  action = 'marketing_email.send',
) {
  return call(app, '/workspaces/ws_1/customer-lifecycle/actions', {
    method: 'POST',
    headers: { 'idempotency-key': key },
    body: JSON.stringify({ action, resourceId, confirmation: 'SEND' }),
  })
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

  it('queues a marketing email and does not call it sent', async () => {
    const { app } = await seed('owner', 'owner_1')
    const draft = await call(app, '/workspaces/ws_1/customer-lifecycle/resources', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'marketing_email',
        name: 'October',
        body: 'Hello synthetic contact',
      }),
    })
    expect(draft.status).toBe(201)
    const resource = (await draft.json()) as {
      id: string
      metrics: { sentCount: null; spentMinor: null }
    }
    expect(resource.metrics.sentCount).toBeNull()
    expect(resource.metrics.spentMinor).toBeNull()
    expect((await audience(app, resource.id)).status).toBe(200)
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

  it('requires explicit canonical audience and never infers it from parent or subject attributes', async () => {
    const { app, store } = await seed('owner', 'owner_1')
    const resource = await draftEmail(app)
    expect((await send(app, resource.id)).status).toBe(400)
    const repo = await store.forWorkspace('ws_1')
    await repo.customerLifecycle.saveSubject({
      id: 'sub_fake',
      displayName: 'Synthetic',
      attributes: { email: 'do-not-send@example.invalid' },
      updatedAt: NOW,
    })
    expect((await audience(app, resource.id, ['sub_fake'])).status).toBe(400)
    expect((await audience(app, resource.id, [])).status).toBe(400)
    expect(await repo.customerLifecycle.listEffects()).toHaveLength(0)
    await store.createOwnedWorkspace(workspace('ws_2'), 'owner_1')
    const other = appFor(store, 'owner_1')
    const cross = await call(
      other,
      `/workspaces/ws_2/customer-lifecycle/resources/${resource.id}/audience`,
      { method: 'POST', body: JSON.stringify({ type: 'crm_contacts', contactIds: ['ct_1'] }) },
    )
    expect(cross.status).toBe(404)
  })

  it('freezes a multi-contact ledger and canonical content, including missing email failures', async () => {
    const { app, store } = await seed('admin')
    const resource = await draftEmail(app)
    expect((await audience(app, resource.id, ['ct_2', 'ct_1', 'ct_1'])).status).toBe(200)
    const response = await send(app, resource.id)
    expect(response.status).toBe(202)
    const result = (await response.json()) as {
      effectId: string
      sent: boolean
      delivery: { intended: number; accepted: number; failed: number; queued: number }
    }
    expect(result.sent).toBe(false)
    expect(result.delivery).toMatchObject({ intended: 2, accepted: 0, failed: 1, queued: 1 })
    const repo = await store.forWorkspace('ws_1')
    const rows = await repo.customerLifecycle.listEmailDeliveries(result.effectId)
    expect(rows.find((row) => row.contactId === 'ct_1')).toMatchObject({
      recipient: 'acceptance@example.invalid',
      subject: 'Synthetic acceptance',
      body: 'Disposable message',
      status: 'queued',
      providerAcceptanceId: null,
    })
    expect(rows.find((row) => row.contactId === 'ct_2')).toMatchObject({
      recipient: null,
      status: 'failed',
      error: 'CANONICAL_CRM_EMAIL_MISSING',
    })
    await audience(app, resource.id, ['ct_1'])
    const replay = await send(app, resource.id)
    expect(((await replay.json()) as typeof result).delivery.intended).toBe(2)
    expect(await repo.customerLifecycle.listEmailDeliveries(result.effectId)).toEqual(rows)
    const detail = await call(
      app,
      `/workspaces/ws_1/customer-lifecycle/effects/${result.effectId}/recipients`,
    )
    expect(detail.status).toBe(200)
    const member = appFor(store, 'member')
    await store.addMembership({
      workspaceId: 'ws_1',
      userId: 'member',
      role: 'member',
      status: 'active',
      joinedAt: NOW,
    })
    expect((await audience(member, resource.id)).status).toBe(403)
    expect(
      (
        await call(
          member,
          `/workspaces/ws_1/customer-lifecycle/effects/${result.effectId}/recipients`,
        )
      ).status,
    ).toBe(403)
  })

  it('rejects cross-workspace canonical contacts, unresolved tokens and action-kind mismatches', async () => {
    const { app, crm } = await seed('owner', 'owner_1')
    await crm.insertRecord(contact('ct_foreign', 'ws_2', 'foreign@example.invalid'), [])
    const resource = await draftEmail(app)
    expect((await audience(app, resource.id, ['ct_foreign'])).status).toBe(400)
    await audience(app, resource.id)
    expect((await send(app, resource.id, KEY, 'sms.send')).status).toBe(400)
    const templated = await call(app, '/workspaces/ws_1/customer-lifecycle/resources', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'marketing_email',
        name: 'Templated',
        body: 'Hello {{email}}',
        tokens: ['email'],
      }),
    })
    const template = (await templated.json()) as { id: string }
    await audience(app, template.id)
    expect((await send(app, template.id)).status).toBe(400)
  })

  it('atomically deduplicates concurrent enqueues and rejects changed idempotency intent', async () => {
    const { app, store } = await seed('owner', 'owner_1')
    const a = await draftEmail(app)
    const b = await draftEmail(app)
    await audience(app, a.id)
    await audience(app, b.id)
    const responses = await Promise.all([send(app, a.id), send(app, a.id)])
    expect(responses.map((r) => r.status)).toEqual([202, 202])
    const results = await Promise.all(responses.map((r) => r.json()))
    expect(results[0].effectId).toBe(results[1].effectId)
    const repo = await store.forWorkspace('ws_1')
    expect(await repo.customerLifecycle.listEffects()).toHaveLength(1)
    expect(await repo.customerLifecycle.listEmailDeliveries(results[0].effectId)).toHaveLength(1)
    expect((await send(app, b.id)).status).toBe(409)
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
