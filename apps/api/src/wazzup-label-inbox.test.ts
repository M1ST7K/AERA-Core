import type { AuthSessionDto } from '@aera/contracts'
import type { CrmService } from './crm-service'
import type { WorkspaceRepository } from '@aera/ingestion'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import type { TeamTenantStore } from './team'
import { WazzupLabelInboxProjection } from './wazzup-label-inbox'
import { WazzupLabelMessageStore, type WazzupInboundMessage } from './wazzup-label-messages'

const KEY = Buffer.alloc(32, 13).toString('base64')
const W = 'ws_test_owner'
const CONN = 'conn_label_test'
const NOW = new Date('2026-11-15T17:00:00Z')

function fake() {
  const docs = new Map<string, { collection: string; id: string; doc: Record<string, unknown> }>()
  const connections = [{ id: CONN, workspaceId: W, providerKey: 'wazzup_label',
    health: { status: 'healthy', lastWebhookAt: NOW.toISOString() } }]
  const repo = {
    workspaceId: W,
    listConnections: async () => connections,
    listWorkspaceDocuments: async (collection: string) =>
      [...docs.values()].filter((doc) => doc.collection === collection),
    getWorkspaceDocument: async (collection: string, id: string) =>
      docs.get(collection + ':' + id),
    putWorkspaceDocument: async (doc: { collection: string; id: string; doc: Record<string, unknown> }) => {
      docs.set(doc.collection + ':' + doc.id, doc)
    },
  } as unknown as WorkspaceRepository
  const store = { forWorkspace: async (id: string) => {
    if (id !== W) throw new Error('WORKSPACE_NOT_FOUND')
    return repo
  } } as unknown as TeamTenantStore
  const archive = new WazzupLabelMessageStore(KEY)
  const projection = new WazzupLabelInboxProjection(store, KEY)
  const event = (id: string, type: 'whatsapp' | 'telegram'): WazzupInboundMessage => ({
    messageId: id, channelId: '5f3f029a-8e76-4203-9434-fd490f8db848',
    chatId: '79990001122', chatType: type, direction: 'inbound',
    text: 'PRIVATE CUSTOMER TEXT', timestamp: NOW.getTime(),
    webhookId: '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
  })
  return { docs, connections, repo, store, archive, projection, event }
}

describe('encrypted Wazzup Label virtual Inbox', () => {
  it('preserves encrypted originals while exposing opaque, stable conversation IDs', async () => {
    const t = fake()
    const e = t.event('a14325c0-97c0-43dd-917e-f0ad7460b6a9', 'whatsapp')
    expect((await t.archive.append(t.repo, CONN, [e], NOW)).imported).toBe(1)
    expect((await t.archive.append(t.repo, CONN, [e], NOW)).duplicates).toBe(1)
    expect(JSON.stringify([...t.docs.values()])).not.toContain('PRIVATE CUSTOMER TEXT')
    expect(JSON.stringify([...t.docs.values()])).not.toContain('79990001122')
    const first = await t.projection.read(W)
    expect(first.channels).toMatchObject([{ source: 'wazzup_label', sourceConnectionId: CONN, transports: ['whatsapp'] }])
    expect(first.conversations).toHaveLength(1)
    expect(first.conversations[0]).toMatchObject({ readOnly: true, phone: '79990001122', unreadCount: 0 })
    const chat = first.conversations[0]!
    expect(chat.id).toMatch(/^wlchat_[A-Za-z0-9_-]{36}$/)
    expect(chat.id).not.toContain(e.chatId)
    expect(first.messages.get(chat.id)).toMatchObject([{ body: 'PRIVATE CUSTOMER TEXT' }])
    expect((await t.projection.read(W)).conversations[0]!.id).toBe(chat.id)
    await expect(t.projection.read('ws_other')).rejects.toThrow('WORKSPACE_NOT_FOUND')
  })

  it('separates types, excludes disconnected sources, and never invents CRM links', async () => {
    const t = fake()
    await t.archive.append(t.repo, CONN, [
      t.event('a14325c0-97c0-43dd-917e-f0ad7460b6a9', 'whatsapp'),
      t.event('f14325c0-97c0-43dd-917e-f0ad7460b6a9', 'telegram'),
    ], NOW)
    const snap = await t.projection.read(W)
    expect(snap.conversations).toHaveLength(2)
    expect(new Set(snap.conversations.map((x) => x.id)).size).toBe(2)
    expect(snap.channels[0]!.transports).toEqual(['whatsapp', 'telegram'])
    expect(snap.conversations.every((x) => x.contactId === null && x.dealId === null)).toBe(true)
    t.connections[0]!.health.status = 'disconnected'
    expect((await t.projection.read(W)).conversations).toEqual([])
    expect(t.docs.size).toBe(2)
  })

  it('adds only verified inbound channel marks and never marks outbound-only as connected', async () => {
    const t = fake()
    const event = { ...t.event('a14325c0-97c0-43dd-917e-f0ad7460b6a9', 'whatsapp'),
      direction: 'outbound' as const }
    await t.archive.append(t.repo, CONN, [event], NOW)
    const archive = await t.projection.read(W)
    expect(archive.conversations).toHaveLength(1)
    expect(archive.channels[0]?.transports).toEqual([])
  })

  it('links only existing and unambiguous CRM contact/deal without creating new records', async () => {
    const t = fake()
    await t.archive.append(t.repo, CONN, [
      t.event('a14325c0-97c0-43dd-917e-f0ad7460b6a9', 'whatsapp'),
    ], NOW)
    const calls: string[] = []
    const crm = { store: { listRecords: async (_workspace: string, type: string, query: { phoneDigits?: string; limit: number }) => {
      calls.push(type + ':' + String(query.phoneDigits ?? '-') + ':' + query.limit)
      return { items: type === 'contact'
        ? [{ id: 'contact_existing', objectType: 'contact', phone: '+7 999 000 11 22' }]
        : [{ id: 'deal_existing', objectType: 'deal' }] }
    } } } as unknown as CrmService
    const reader = new WazzupLabelInboxProjection(t.store, KEY, crm)
    const snap = await reader.read(W)
    expect(snap.conversations[0]).toMatchObject({
      contactId: 'contact_existing', dealId: 'deal_existing',
    })
    expect(calls).toEqual(['contact:79990001122:2', 'deal:-:20'])
  })

  it('exposes authorized chat history via the shared Inbox but blocks legacy OAuth send', async () => {
    const id = 'wlchat_123456789012345678901234567890123456'
    const when = NOW.toISOString()
    const chat = {
      id, channelId: 'wlchannel_123', provider: 'wazzup' as const,
      channelName: 'Wazzup Label' as const, transport: 'whatsapp',
      title: 'Client', phone: null, username: null, contactId: null, dealId: null,
      assigneeUserId: null, status: 'open' as const, unreadCount: 0 as const,
      lastMessageAt: when, lastMessagePreview: 'Hi', lastDirection: 'in' as const,
      readOnly: true as const,
    }
    const fakeProjection = { read: async () => ({
      channels: [{ id: chat.channelId, provider: 'wazzup' as const, source: 'wazzup_label' as const,
        name: 'Wazzup Label' as const, status: 'active' as const, transports: ['whatsapp'],
        autoCreateDeal: false as const, lastInboundAt: when, widgetUrl: null }],
      conversations: [chat],
      messages: new Map([[id, [{ id: 'wlmsg_fixture', direction: 'in' as const, body: 'Hi',
        attachments: [] as [], authorUserId: null, authorName: null,
        status: 'received' as const, sentAt: when }]]]),
    }) }
    const ctx = await bootstrapDemoApi({ inbox: { wazzupLabel: fakeProjection } })
    const login = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    const bearer = (await login.json() as AuthSessionDto).accessToken
    const send = (method: string, url: string, key = bearer) =>
      ctx.app.request('/v1/workspaces/' + DEMO_WORKSPACE_ID + '/inbox/' + url, {
        method,
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        ...(method === 'POST' || method === 'PATCH' ? { body: JSON.stringify({ text: 'NEVER SENT' }) } : {}),
      })
    const channels = await send('GET', 'channels')
    expect(channels.status).toBe(200)
    expect((await channels.json() as { channels: unknown[] }).channels).toHaveLength(1)
    const conversations = await send('GET', 'conversations')
    expect((await conversations.json() as { conversations: Array<{ id: string; readOnly: boolean }> })
      .conversations).toMatchObject([{ id, readOnly: true }])
    expect((await send('GET', 'conversations/' + id)).status).toBe(200)
    expect((await send('POST', 'conversations/' + id + '/read')).status).toBe(200)
    expect((await send('POST', 'conversations/' + id + '/messages')).status).toBe(409)
    expect((await send('PATCH', 'conversations/' + id)).status).toBe(409)
    expect((await send('GET', 'conversations/' + id, 'bad-token')).status).not.toBe(200)
  })
  it('maps confirmed provider accounts into tenant-safe editable conversations', async () => {
    const t = fake()
    await t.archive.append(t.repo, CONN, [t.event('a14325c0-97c0-43dd-917e-f0ad7460b6a9', 'telegram')], NOW)
    const gateway = {
      channels: async () => [
        { id: '5f3f029a-8e76-4203-9434-fd490f8db848', transport: 'telegram', status: 'active', name: 'Support' },
        { id: '0b1f7601-1e21-4ae8-b105-51d028182a', transport: 'whatsapp', status: 'disabled', name: 'Sales' },
      ],
      send: async (_ws: string, _connection: string, target: { chatId: string }, text: string, clientMessageId: string) => {
        expect(target.chatId).toBe('79990001122')
        expect(text).toBe('Thanks')
        expect(clientMessageId).toBe('d043bc4c-62c5-4ca3-b581-9b35e7f9a200')
        return '0b1f7601-1e21-4ae8-b105-51d028182a'
      },
    } as unknown as import('./wazzup-label-client').WazzupLabelClient
    const reader = new WazzupLabelInboxProjection(t.store, KEY, undefined, gateway)
    const snapshot = await reader.read(W)
    const chat = snapshot.conversations[0]!
    expect(chat.readOnly).toBe(false)
    expect(snapshot.channels[0]?.transports).toEqual(['telegram', 'whatsapp'])
    expect(snapshot.channels[0]?.availableTransports).toEqual(['telegram'])
    expect(snapshot.channels[0]?.pendingTransports).toEqual(['whatsapp'])
    expect(snapshot.channels[0]?.accounts?.map((x) => x.status)).toEqual(['active', 'disabled'])
    expect(JSON.stringify(snapshot.channels)).not.toContain('79990001122')
    expect(JSON.stringify(snapshot.channels)).not.toContain('5f3f029a-8e76-4203-9434-fd490f8db848')
    await expect(reader.send(W, chat.id, 'Thanks', 'd043bc4c-62c5-4ca3-b581-9b35e7f9a200'))
      .resolves.toBe('0b1f7601-1e21-4ae8-b105-51d028182a')
    await expect(reader.send('ws_other', chat.id, 'Thanks', 'd043bc4c-62c5-4ca3-b581-9b35e7f9a200')).rejects.toThrow()
  })

  it('keeps archived history read-only when provider is inactive or OAuth probe fails', async () => {
    const t = fake()
    await t.archive.append(t.repo, CONN, [t.event('a14325c0-97c0-43dd-917e-f0ad7460b6a9', 'telegram')], NOW)
    const offline = new WazzupLabelInboxProjection(t.store, KEY, undefined, {
      channels: async () => [{ id: '5f3f029a-8e76-4203-9434-fd490f8db848', transport: 'telegram', status: 'disabled', name: 'Offline' }],
    } as unknown as import('./wazzup-label-client').WazzupLabelClient)
    expect((await offline.read(W)).conversations[0]?.readOnly).toBe(true)
    const unavailable = new WazzupLabelInboxProjection(t.store, KEY, undefined, {
      channels: async () => { throw Error('OAuth revoked') },
    } as unknown as import('./wazzup-label-client').WazzupLabelClient)
    expect((await unavailable.read(W)).conversations[0]?.readOnly).toBe(true)
  })

  it('returns HTTP 202 queued for verified Label outbound, never a fake delivery receipt', async () => {
    const id = 'wlchat_123456789012345678901234567890123456'
    const when = NOW.toISOString()
    const chat = {
      id, channelId: 'wlchannel_123', provider: 'wazzup' as const,
      channelName: 'Wazzup Label' as const, transport: 'telegram',
      title: 'Telegram recipient', phone: null, username: null, contactId: null, dealId: null,
      assigneeUserId: null, status: 'open' as const, unreadCount: 0 as const,
      lastMessageAt: when, lastMessagePreview: 'Hi', lastDirection: 'in' as const,
      readOnly: false,
    }
    const sent: string[] = []
    const fixture = {
      read: async () => ({
        channels: [],
        conversations: [chat],
        messages: new Map([[id, [{ id: 'wlmsg_fixture', direction: 'in' as const,
          body: 'Hi', attachments: [] as [], authorUserId: null, authorName: null,
          status: 'received' as const, sentAt: when }]]]),
      }),
      send: async (_workspaceId: string, conversationId: string, text: string, clientMessageId: string) => {
        sent.push([conversationId, text, clientMessageId].join(':'))
        return '020e3f61-e5df-447f-8ef9-ce8258e92c7a'
      },
    }
    const ctx = await bootstrapDemoApi({ inbox: { wazzupLabel: fixture } })
    const login = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    const token = (await login.json() as AuthSessionDto).accessToken
    const base = '/v1/workspaces/' + DEMO_WORKSPACE_ID + '/inbox/conversations/' + id + '/messages'
    const req = (payload: unknown) => ctx.app.request(base, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    expect((await req({ text: 'Hi', clientMessageId: 'bad' })).status).toBe(400)
    expect(sent).toHaveLength(0)
    const ok = await req({ text: 'Hello', clientMessageId: 'd043bc4c-62c5-4ca3-b581-9b35e7f9a200' })
    expect(ok.status).toBe(202)
    expect(await ok.json()).toMatchObject({ queued: true, requestId: '020e3f61-e5df-447f-8ef9-ce8258e92c7a' })
    expect(sent).toEqual([id + ':Hello:d043bc4c-62c5-4ca3-b581-9b35e7f9a200'])
  })

})
