import type { AuthSessionDto } from '@aera/contracts'
import type { CrmService } from './crm-service'
import { WazzupLabelOutboundFiles, type WazzupLabelMessaging } from './wazzup-label-messaging'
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
  const connections = [
    {
      id: CONN,
      workspaceId: W,
      providerKey: 'wazzup_label',
      health: { status: 'healthy', lastWebhookAt: NOW.toISOString() },
    },
  ]
  const repo = {
    workspaceId: W,
    listConnections: async () => connections,
    listWorkspaceDocuments: async (collection: string) =>
      [...docs.values()].filter((doc) => doc.collection === collection),
    getWorkspaceDocument: async (collection: string, id: string) => docs.get(collection + ':' + id),
    putWorkspaceDocument: async (doc: {
      collection: string
      id: string
      doc: Record<string, unknown>
    }) => {
      docs.set(doc.collection + ':' + doc.id, doc)
    },
  } as unknown as WorkspaceRepository
  const store = {
    forWorkspace: async (id: string) => {
      if (id !== W) throw new Error('WORKSPACE_NOT_FOUND')
      return repo
    },
  } as unknown as TeamTenantStore
  const archive = new WazzupLabelMessageStore(KEY)
  const projection = new WazzupLabelInboxProjection(store, KEY)
  const event = (id: string, type: 'whatsapp' | 'telegram'): WazzupInboundMessage => ({
    messageId: id,
    channelId: '5f3f029a-8e76-4203-9434-fd490f8db848',
    chatId: '79990001122',
    chatType: type,
    direction: 'inbound',
    text: 'PRIVATE CUSTOMER TEXT',
    timestamp: NOW.getTime(),
    webhookId: '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
  })
  return { docs, connections, repo, store, archive, projection, event }
}

describe('encrypted Wazzup Label virtual Inbox', () => {
  it('lists a live connected Label source even before the first message', async () => {
    const t = fake()
    const empty = await t.projection.read(W)
    expect(empty.channels).toHaveLength(1)
    expect(empty.channels[0]).toMatchObject({
      sourceConnectionId: CONN,
      source: 'wazzup_label',
      transports: [],
    })
    expect(empty.conversations).toEqual([])
    expect(empty.messages.size).toBe(0)
    expect(empty.recipients?.size).toBe(0)
  })

  it('preserves encrypted originals while exposing opaque, stable conversation IDs', async () => {
    const t = fake()
    const e = t.event('a14325c0-97c0-43dd-917e-f0ad7460b6a9', 'whatsapp')
    expect((await t.archive.append(t.repo, CONN, [e], NOW)).imported).toBe(1)
    expect((await t.archive.append(t.repo, CONN, [e], NOW)).duplicates).toBe(1)
    expect(JSON.stringify([...t.docs.values()])).not.toContain('PRIVATE CUSTOMER TEXT')
    expect(JSON.stringify([...t.docs.values()])).not.toContain('79990001122')
    const first = await t.projection.read(W)
    expect(first.channels).toMatchObject([
      { source: 'wazzup_label', sourceConnectionId: CONN, transports: ['whatsapp'] },
    ])
    expect(first.conversations).toHaveLength(1)
    expect(first.conversations[0]).toMatchObject({
      readOnly: true,
      phone: '79990001122',
      unreadCount: 0,
    })
    const chat = first.conversations[0]!
    expect(chat.id).toMatch(/^wlchat_[A-Za-z0-9_-]{36}$/)
    expect(chat.id).not.toContain(e.chatId)
    expect(first.messages.get(chat.id)).toMatchObject([{ body: 'PRIVATE CUSTOMER TEXT' }])
    expect((await t.projection.read(W)).conversations[0]!.id).toBe(chat.id)
    await expect(t.projection.read('ws_other')).rejects.toThrow('WORKSPACE_NOT_FOUND')
  })

  it('separates types, excludes disconnected sources, and never invents CRM links', async () => {
    const t = fake()
    await t.archive.append(
      t.repo,
      CONN,
      [
        t.event('a14325c0-97c0-43dd-917e-f0ad7460b6a9', 'whatsapp'),
        t.event('f14325c0-97c0-43dd-917e-f0ad7460b6a9', 'telegram'),
      ],
      NOW,
    )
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
    const event = {
      ...t.event('a14325c0-97c0-43dd-917e-f0ad7460b6a9', 'whatsapp'),
      direction: 'outbound' as const,
    }
    await t.archive.append(t.repo, CONN, [event], NOW)
    const archive = await t.projection.read(W)
    expect(archive.conversations).toHaveLength(1)
    expect(archive.channels[0]?.transports).toEqual([])
    expect(archive.recipients?.has(archive.conversations[0]!.id)).toBe(false)
    expect(archive.messages.get(archive.conversations[0]!.id)?.[0]?.status).toBe('unknown')
  })

  it('links only existing and unambiguous CRM contact/deal without creating new records', async () => {
    const t = fake()
    await t.archive.append(
      t.repo,
      CONN,
      [t.event('a14325c0-97c0-43dd-917e-f0ad7460b6a9', 'whatsapp')],
      NOW,
    )
    const calls: string[] = []
    const crm = {
      store: {
        listRecords: async (
          _workspace: string,
          type: string,
          query: { phoneDigits?: string; limit: number },
        ) => {
          calls.push(type + ':' + String(query.phoneDigits ?? '-') + ':' + query.limit)
          return {
            items:
              type === 'contact'
                ? [{ id: 'contact_existing', objectType: 'contact', phone: '+7 999 000 11 22' }]
                : [{ id: 'deal_existing', objectType: 'deal' }],
          }
        },
      },
    } as unknown as CrmService
    const reader = new WazzupLabelInboxProjection(t.store, KEY, crm)
    const snap = await reader.read(W)
    expect(snap.conversations[0]).toMatchObject({
      contactId: 'contact_existing',
      dealId: 'deal_existing',
    })
    expect(calls).toEqual(['contact:79990001122:2', 'deal:-:20'])
  })

  it('exposes authorized chat history via the shared Inbox but blocks legacy OAuth send', async () => {
    const id = 'wlchat_123456789012345678901234567890123456'
    const when = NOW.toISOString()
    const chat = {
      id,
      channelId: 'wlchannel_123',
      provider: 'wazzup' as const,
      channelName: 'Wazzup Label' as const,
      transport: 'whatsapp',
      title: 'Client',
      phone: null,
      username: null,
      contactId: null,
      dealId: null,
      assigneeUserId: null,
      status: 'open' as const,
      unreadCount: 0 as const,
      lastMessageAt: when,
      lastMessagePreview: 'Hi',
      lastDirection: 'in' as const,
      readOnly: true as const,
    }
    const fakeProjection = {
      read: async () => ({
        channels: [
          {
            id: chat.channelId,
            sourceConnectionId: 'conn_fixture',
            provider: 'wazzup' as const,
            source: 'wazzup_label' as const,
            name: 'Wazzup Label' as const,
            status: 'active' as const,
            transports: ['whatsapp'],
            autoCreateDeal: false as const,
            lastInboundAt: when,
            widgetUrl: null,
          },
        ],
        conversations: [chat],
        messages: new Map([
          [
            id,
            [
              {
                id: 'wlmsg_fixture',
                direction: 'in' as const,
                body: 'Hi',
                attachments: [] as [],
                authorUserId: null,
                authorName: null,
                status: 'received' as const,
                sentAt: when,
              },
            ],
          ],
        ]),
      }),
    }
    const ctx = await bootstrapDemoApi({ inbox: { wazzupLabel: fakeProjection } })
    const login = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    const bearer = ((await login.json()) as AuthSessionDto).accessToken
    const send = (method: string, url: string, key = bearer) =>
      ctx.app.request('/v1/workspaces/' + DEMO_WORKSPACE_ID + '/inbox/' + url, {
        method,
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        ...(method === 'POST' || method === 'PATCH'
          ? { body: JSON.stringify({ text: 'NEVER SENT' }) }
          : {}),
      })
    const channels = await send('GET', 'channels')
    expect(channels.status).toBe(200)
    expect(((await channels.json()) as { channels: unknown[] }).channels).toHaveLength(1)
    const conversations = await send('GET', 'conversations')
    expect(
      ((await conversations.json()) as { conversations: Array<{ id: string; readOnly: boolean }> })
        .conversations,
    ).toMatchObject([{ id, readOnly: true }])
    expect((await send('GET', 'conversations/' + id)).status).toBe(200)
    expect((await send('POST', 'conversations/' + id + '/read')).status).toBe(200)
    expect((await send('POST', 'conversations/' + id + '/messages')).status).toBe(409)
    expect((await send('PATCH', 'conversations/' + id)).status).toBe(409)
    // Presentation overrides are authorized even though Wazzup Label provider writes stay blocked.
    const manage = (method: 'PATCH' | 'DELETE', body?: Record<string, unknown>) =>
      ctx.app.request('/v1/workspaces/' + DEMO_WORKSPACE_ID + '/inbox/conversations/' + id, {
        method,
        headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    expect((await manage('PATCH', { status: 'closed' })).status).toBe(409)
    const renamed = await manage('PATCH', { displayName: 'Клиент А' })
    expect(renamed.status).toBe(200)
    expect(((await renamed.json()) as { conversation: { title: string } }).conversation.title).toBe(
      'Клиент А',
    )
    const renamedList = await send('GET', 'conversations')
    expect(
      ((await renamedList.json()) as { conversations: Array<{ title: string }> }).conversations[0]
        ?.title,
    ).toBe('Клиент А')
    expect((await manage('DELETE')).status).toBe(200)
    const invisible = await send('GET', 'conversations')
    expect(((await invisible.json()) as { conversations: unknown[] }).conversations).toHaveLength(0)
    const hidden = await send('GET', 'conversations?visibility=hidden')
    expect(
      ((await hidden.json()) as { conversations: Array<{ title: string }> }).conversations[0]
        ?.title,
    ).toBe('Клиент А')
    // The original archived message remains readable and the chat can return to the Inbox.
    const detail = await send('GET', 'conversations/' + id)
    expect(((await detail.json()) as { messages: unknown[] }).messages).toHaveLength(1)
    expect((await manage('PATCH', { hidden: false })).status).toBe(200)
    const restored = await send('GET', 'conversations')
    expect(((await restored.json()) as { conversations: unknown[] }).conversations).toHaveLength(1)
    expect((await send('GET', 'conversations/' + id, 'bad-token')).status).not.toBe(200)
  })

  it('enables only verified customer OAuth reply and returns accepted, never delivered', async () => {
    const id = 'wlchat_123456789012345678901234567890123456'
    const sourceId = 'conn_label_test'
    const channelId = '5f3f029a-8e76-4203-9434-fd490f8db848'
    const recipient = {
      sourceConnectionId: sourceId,
      channelId,
      chatId: '79990001122',
      chatType: 'whatsapp' as const,
    }
    const fakeProjection = {
      read: async () => ({
        channels: [
          {
            id: 'wlchannel_123',
            sourceConnectionId: sourceId,
            provider: 'wazzup' as const,
            source: 'wazzup_label' as const,
            name: 'Wazzup Label' as const,
            status: 'active' as const,
            transports: ['whatsapp'],
            autoCreateDeal: false as const,
            lastInboundAt: NOW.toISOString(),
            widgetUrl: null,
          },
        ],
        conversations: [
          {
            id,
            channelId: 'wlchannel_123',
            provider: 'wazzup' as const,
            channelName: 'Wazzup Label' as const,
            transport: 'whatsapp',
            title: 'Client',
            phone: null,
            username: null,
            contactId: null,
            dealId: null,
            assigneeUserId: null,
            status: 'open' as const,
            unreadCount: 0 as const,
            lastMessageAt: NOW.toISOString(),
            lastMessagePreview: 'Hi',
            lastDirection: 'in' as const,
            readOnly: true as const,
          },
        ],
        messages: new Map([
          [
            id,
            [
              {
                id: 'wlmsg_hello',
                direction: 'in' as const,
                body: 'Hi',
                attachments: [] as [],
                authorUserId: null,
                authorName: null,
                status: 'received' as const,
                sentAt: NOW.toISOString(),
              },
            ],
          ],
        ]),
        recipients: new Map([[id, recipient]]),
        messageIds: new Map([['wlmsg_hello', 'a14325c0-97c0-43dd-917e-f0ad7460b6a1']]),
      }),
    }
    const sends: Array<{ workspace: string; text: string; clientMessageId: string }> = []
    const options: Array<Record<string, string>> = []
    const labelMessaging = {
      canSend: async (workspace: string, item: typeof recipient) =>
        workspace === DEMO_WORKSPACE_ID && item.channelId === channelId,
      channels: async () => [
        { id: channelId, transport: 'whatsapp', name: 'Business', active: true },
      ],
      send: async (
        workspace: string,
        item: typeof recipient,
        text: string,
        clientMessageId: string,
        extra: Record<string, string> = {},
      ) => {
        if (item.channelId !== channelId) throw new Error('wrong channel')
        sends.push({ workspace, text, clientMessageId })
        options.push(extra)
        return '7f3f029a-8e76-4203-9434-fd490f8db850'
      },
    } as unknown as WazzupLabelMessaging
    const labelFiles = new WazzupLabelOutboundFiles(
      Buffer.alloc(32, 9).toString('base64'),
      () => NOW,
    )
    const ctx = await bootstrapDemoApi({
      inbox: { wazzupLabel: fakeProjection, labelMessaging, labelFiles },
    })
    const login = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    const token = ((await login.json()) as AuthSessionDto).accessToken
    const call = (method: string, suffix: string, workspace = DEMO_WORKSPACE_ID) =>
      ctx.app.request('/v1/workspaces/' + workspace + '/inbox/' + suffix, {
        method,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        ...(method === 'POST'
          ? {
              body: JSON.stringify({
                text: 'Hello',
                clientMessageId: 'a14325c0-97c0-43dd-917e-f0ad7460b6a9',
              }),
            }
          : {}),
      })
    const inventory = await call('GET', 'channels')
    expect(inventory.status).toBe(200)
    const sources = (await inventory.json()) as {
      channels: Array<{ availableTransports?: string[] }>
    }
    expect(sources.channels[0]?.availableTransports).toEqual(['whatsapp'])
    const detail = await call('GET', 'conversations/' + id)
    expect(detail.status).toBe(200)
    expect(
      ((await detail.json()) as { conversation: { readOnly: boolean } }).conversation.readOnly,
    ).toBe(false)
    const reply = await call('POST', 'conversations/' + id + '/messages')
    expect(reply.status).toBe(202)
    const body = (await reply.json()) as { queued: boolean; requestId: string; message?: unknown }
    expect(body).toEqual({ queued: true, requestId: '7f3f029a-8e76-4203-9434-fd490f8db850' })
    expect(body.message).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain(recipient.chatId)
    expect(sends).toEqual([
      {
        workspace: DEMO_WORKSPACE_ID,
        text: 'Hello',
        clientMessageId: 'a14325c0-97c0-43dd-917e-f0ad7460b6a9',
      },
    ])
    expect((await call('POST', 'conversations/' + id + '/messages', 'ws_other')).status).not.toBe(
      202,
    )
    expect((await call('POST', 'conversations/wlchat_doesnotexist/messages')).status).toBe(404)
    expect(sends).toHaveLength(1)

    // Checklist 16, 21, 23: one file or text, a quote by opaque message ID.
    const post = (payload: Record<string, unknown>) =>
      ctx.app.request(
        '/v1/workspaces/' + DEMO_WORKSPACE_ID + '/inbox/conversations/' + id + '/messages',
        {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({
            clientMessageId: 'b14325c0-97c0-43dd-917e-f0ad7460b6a9',
            ...payload,
          }),
        },
      )
    const png = Buffer.from('fake-png-bytes').toString('base64')
    const file = { fileName: 'счёт.png', contentType: 'image/png', contentBase64: png }
    expect((await post({ file })).status).toBe(202)
    expect(sends.at(-1)?.text).toBe('')
    const link = options.at(-1)?.['contentUri'] ?? ''
    expect(link).toMatch(/^https:\/\/api\.aera-platform\.ru\/v1\/public\/wazzup-label\/files\//)
    const target = labelFiles.verify(link.split('/files/')[1]!)
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    expect((await labelFiles.read(repo, target!.id))?.contentBase64).toBe(png)
    for (const bad of [
      { text: 'и текст', file },
      { file: { ...file, contentType: 'application/x-msdownload' } },
      { file: { ...file, contentBase64: 'A'.repeat(2_700_000) } },
      { text: 'Ответ', quotedMessageId: 'wlmsg_other_chat' },
    ])
      expect((await post(bad)).status).toBe(400)
    expect(sends).toHaveLength(2)
    expect((await post({ text: 'Ответ', quotedMessageId: 'wlmsg_hello' })).status).toBe(202)
    expect(options.at(-1)).toEqual({ quotedMessageId: 'a14325c0-97c0-43dd-917e-f0ad7460b6a1' })
  })
})
