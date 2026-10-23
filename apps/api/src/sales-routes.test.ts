import type { AuthService } from '@aera/auth'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it } from 'vitest'
import { createApp } from './app'

const NOW = '2026-10-22T12:00:00.000Z'

function workspace(id: string): Workspace {
  return {
    id,
    name: id,
    status: 'active',
    baseCurrency: 'EUR',
    timezone: 'Europe/Amsterdam',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
}

type MailInput = {
  workspaceId: string
  from: string
  to: string
  subject: string
  text: string
}

function appFor(
  store: MemoryTenantStore,
  userId: string,
  mail?: (input: MailInput) => Promise<{ acceptanceId: string }>,
) {
  const auth = {
    resolveAccess: async () => ({ userId, sessionId: 'session' }),
  } as unknown as AuthService
  return createApp({
    runtime: { store } as unknown as IntegrationRuntime,
    auth,
    trackingSites: new Map(),
    corsOrigins: [],
    now: () => new Date(NOW),
    ...(mail ? { salesMail: async (input) => mail(input) } : {}),
  })
}

async function post(
  app: ReturnType<typeof createApp>,
  path: string,
  body: unknown,
  key = 'idem-1',
) {
  return app.request(`http://aera.test/v1${path}`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test',
      'content-type': 'application/json',
      'idempotency-key': key,
    },
    body: JSON.stringify(body),
  })
}

describe('sales operations API', () => {
  it('sends only after the transport accepts and then replays the same response', async () => {
    const store = new MemoryTenantStore()
    await store.createOwnedWorkspace(workspace('ws_1'), 'user_1')
    const sent: MailInput[] = []
    const app = appFor(store, 'user_1', async (input) => {
      sent.push(input)
      return { acceptanceId: 'smtp_1' }
    })
    const mailbox = await post(app, '/workspaces/ws_1/sales-operations', {
      action: 'save_mailbox',
      origin: 'user',
      scope: 'personal',
      name: 'Personal',
      address: 'owner@example.com',
    })
    expect(mailbox.status).toBe(200)
    const mailboxId = ((await mailbox.json()) as { record: { id: string } }).record.id
    const queued = await post(
      app,
      '/workspaces/ws_1/sales-operations',
      {
        action: 'queue_message',
        origin: 'user',
        mailboxId,
        to: 'buyer@example.com',
        subject: 'Hello',
        body: 'Hello',
      },
      'idem-queue',
    )
    const messageId = ((await queued.json()) as { record: { id: string } }).record.id
    const preview = await app.request('http://aera.test/v1/workspaces/ws_1/sales-operations', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'preview_message', origin: 'user', body: 'Hello {{name}}' }),
    })
    const previewBody = (await preview.json()) as { sent: boolean; code: string }
    expect(previewBody.sent).toBe(false)
    expect(previewBody.code).toBe('PREVIEW')
    const response = await post(
      app,
      '/workspaces/ws_1/sales-operations',
      { action: 'send_message', origin: 'user', confirm: true, messageId },
      'idem-send',
    )
    const body = (await response.json()) as {
      sent: boolean
      auditEventId: string
      record: { status: string }
    }
    expect(response.status).toBe(200)
    expect(body.sent).toBe(true)
    expect(body.auditEventId).toBeTruthy()
    expect(body.record.status).toBe('sent')
    expect(sent).toEqual([
      {
        workspaceId: 'ws_1',
        from: 'owner@example.com',
        to: 'buyer@example.com',
        subject: 'Hello',
        text: 'Hello',
      },
    ])
    const replay = await post(
      app,
      '/workspaces/ws_1/sales-operations',
      { action: 'send_message', origin: 'user', confirm: true, messageId },
      'idem-send',
    )
    expect(replay.status).toBe(200)
    expect(sent).toHaveLength(1)
  })

  it('keeps a message queued when no transport is configured', async () => {
    const store = new MemoryTenantStore()
    await store.createOwnedWorkspace(workspace('ws_1'), 'user_1')
    const app = appFor(store, 'user_1')
    const mailbox = await post(app, '/workspaces/ws_1/sales-operations', {
      action: 'save_mailbox',
      origin: 'user',
      scope: 'personal',
      name: 'Personal',
      address: 'owner@example.com',
    })
    const mailboxId = ((await mailbox.json()) as { record: { id: string } }).record.id
    const queued = await post(
      app,
      '/workspaces/ws_1/sales-operations',
      {
        action: 'queue_message',
        origin: 'user',
        mailboxId,
        to: 'buyer@example.com',
        subject: 'Hello',
        body: 'Hello',
      },
      'idem-queue',
    )
    const messageId = ((await queued.json()) as { record: { id: string } }).record.id
    const response = await post(
      app,
      '/workspaces/ws_1/sales-operations',
      { action: 'send_message', origin: 'user', confirm: true, messageId },
      'idem-send',
    )
    const body = (await response.json()) as {
      sent: boolean
      code: string
      record: { status: string }
    }
    expect(body.sent).toBe(false)
    expect(body.code).toBe('transport_unavailable')
    expect(body.record.status).toBe('queued')
  })

  it('denies forecast commit to a member and hides the other workspace', async () => {
    const store = new MemoryTenantStore()
    await store.createOwnedWorkspace(workspace('ws_1'), 'owner_user')
    await store.createWorkspace(workspace('ws_2'))
    await store.addMembership({
      workspaceId: 'ws_1',
      userId: 'member_user',
      role: 'member',
      status: 'active',
      joinedAt: NOW,
    })
    await store.addMembership({
      workspaceId: 'ws_2',
      userId: 'owner_user',
      role: 'owner',
      status: 'active',
      joinedAt: NOW,
    })
    const member = appFor(store, 'member_user')
    const denied = await post(member, '/workspaces/ws_1/sales-operations', {
      action: 'commit_forecast',
      origin: 'user',
      confirm: true,
      currency: 'EUR',
      amountMinor: 100,
      periodStart: '2026-10-01T00:00:00.000Z',
      periodEnd: '2026-11-01T00:00:00.000Z',
    })
    expect(denied.status).toBe(403)
    const owner = appFor(store, 'owner_user')
    const saved = await post(owner, '/workspaces/ws_2/sales-operations', {
      action: 'save_forecast_item',
      origin: 'user',
      subjectType: 'deal',
      subjectId: 'deal_2',
      stage: 'proposal',
      category: 'pipeline',
      amountMinor: 100,
      currency: 'EUR',
      periodStart: '2026-10-01T00:00:00.000Z',
      periodEnd: '2026-11-01T00:00:00.000Z',
    })
    expect(saved.status).toBe(200)
    const leaked = await member.request(
      'http://aera.test/v1/workspaces/ws_1/sales-operations?section=forecast&periodStart=2026-10-01T00:00:00.000Z&periodEnd=2026-11-01T00:00:00.000Z',
      { headers: { authorization: 'Bearer test' } },
    )
    const page = (await leaked.json()) as { lists: { forecast_item: { items: unknown[] } } }
    expect(page.lists.forecast_item.items).toEqual([])
    const foreign = await member.request('http://aera.test/v1/workspaces/ws_2/sales-operations', {
      headers: { authorization: 'Bearer test' },
    })
    expect(foreign.status).toBe(404)
  })

  it('rejects an AI origin and a transport failure', async () => {
    const store = new MemoryTenantStore()
    await store.createOwnedWorkspace(workspace('ws_1'), 'user_1')
    const app = appFor(store, 'user_1', async () => {
      throw new Error('smtp down')
    })
    const ai = await post(app, '/workspaces/ws_1/sales-operations', {
      action: 'log_call',
      origin: 'AI',
      confirm: true,
      direction: 'inbound',
      outcome: 'missed',
      durationSeconds: null,
      subjectType: 'deal',
      subjectId: 'deal_1',
      occurredAt: NOW,
    })
    expect(ai.status).toBe(403)
    const mailbox = await post(
      app,
      '/workspaces/ws_1/sales-operations',
      {
        action: 'save_mailbox',
        origin: 'user',
        scope: 'personal',
        name: 'Personal',
        address: 'owner@example.com',
      },
      'idem-mbx',
    )
    const mailboxId = ((await mailbox.json()) as { record: { id: string } }).record.id
    const queued = await post(
      app,
      '/workspaces/ws_1/sales-operations',
      {
        action: 'queue_message',
        origin: 'user',
        mailboxId,
        to: 'buyer@example.com',
        subject: 'Hello',
        body: 'Hello',
      },
      'idem-queue',
    )
    const messageId = ((await queued.json()) as { record: { id: string } }).record.id
    const failed = await post(
      app,
      '/workspaces/ws_1/sales-operations',
      { action: 'send_message', origin: 'user', confirm: true, messageId },
      'idem-fail',
    )
    const body = (await failed.json()) as { sent: boolean; record: { status: string } }
    expect(body.sent).toBe(false)
    expect(body.record.status).toBe('failed')
  })
})
