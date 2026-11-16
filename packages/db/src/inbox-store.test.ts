import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import {
  DrizzleInboxStore,
  MemoryInboxStore,
  type InboxConversation,
  type InboxMessage,
  type InboxStore,
} from './inbox-store'
import * as s from './schema'

const at = '2026-11-11T10:00:00.000Z'

async function contract(store: InboxStore) {
  await store.insertChannel({
    id: 'inch_1',
    workspaceId: 'ws_inbox',
    provider: 'messenger',
    name: 'Chats',
    status: 'active',
    externalId: null,
    credential: {
      workspaceId: 'ws_inbox',
      connectionId: 'inch_1',
      providerKey: 'inbox:messenger',
      iv: 'iv',
      tag: 'tag',
      ciphertext: 'cipher',
      keyVersion: 1,
      createdAt: at,
      rotatedAt: null,
      expiresAt: null,
    },
    webhookSecretDigest: 'digest',
    autoCreateDeal: true,
    lastError: null,
    lastInboundAt: null,
    createdBy: 'user_1',
    createdAt: at,
    updatedAt: at,
  })
  expect((await store.listChannels('ws_inbox')).map((c) => c.id)).toEqual(['inch_1'])
  expect(await store.listChannels('ws_other')).toEqual([])

  const candidate: InboxConversation = {
    id: 'inc_1',
    workspaceId: 'ws_inbox',
    channelId: 'inch_1',
    transport: 'chat',
    externalChannelId: 'ch-1',
    externalChatId: '79990001122',
    title: 'Анна',
    phone: '+79990001122',
    username: null,
    contactId: null,
    dealId: null,
    assigneeUserId: null,
    status: 'open',
    unreadCount: 0,
    needsHumanReply: true,
    lastMessageAt: at,
    lastMessagePreview: '',
    lastDirection: 'in',
    createdAt: at,
    updatedAt: at,
  }
  const first = await store.upsertConversation(candidate)
  const again = await store.upsertConversation({ ...candidate, id: 'inc_2', title: 'Другое' })
  expect(again.id).toBe(first.id)
  expect(again.title).toBe('Анна')

  const message: InboxMessage = {
    id: 'inm_1',
    workspaceId: 'ws_inbox',
    conversationId: first.id,
    direction: 'in',
    externalMessageId: 'ext-1',
    body: 'Здравствуйте',
    attachments: [],
    authorUserId: null,
    authorName: 'Анна',
    status: 'received',
    error: null,
    sentAt: at,
    createdAt: at,
  }
  expect(await store.insertMessage(message)).toBe(true)
  expect(await store.insertMessage({ ...message, id: 'inm_dup' })).toBe(false)
  expect(
    await store.insertMessage({
      ...message,
      id: 'inm_2',
      externalMessageId: null,
      direction: 'out',
      body: 'Добрый день',
      sentAt: '2026-11-11T10:01:00.000Z',
    }),
  ).toBe(true)
  await store.bumpUnread('ws_inbox', first.id)
  await store.bumpUnread('ws_inbox', first.id)
  await store.bumpUnread('ws_other', first.id)
  expect(await store.countUnread('ws_inbox')).toBe(2)
  await store.updateConversation('ws_inbox', first.id, { contactId: 'ct_1', unreadCount: 0 })
  expect((await store.listConversations('ws_inbox', { contactId: 'ct_1', limit: 10 })).length).toBe(
    1,
  )
  expect(
    (await store.listConversations('ws_inbox', { assigneeUserId: null, limit: 10 })).length,
  ).toBe(1)
  expect(await store.getConversation('ws_other', first.id)).toBeNull()
  expect(await store.getConversationView('ws_inbox', first.id)).toBeNull()
  await store.setConversationView('ws_inbox', first.id, { displayName: 'Маша' }, at)
  await store.setConversationView('ws_inbox', first.id, { hiddenAt: at }, at)
  expect(await store.getConversationView('ws_inbox', first.id)).toEqual({
    conversationId: first.id,
    displayName: 'Маша',
    hiddenAt: at,
  })
  expect(
    (await store.listConversations('ws_inbox', { visibility: 'active', limit: 1 })).map(
      (item) => item.id,
    ),
  ).toEqual([])
  expect(
    (await store.listConversations('ws_inbox', { visibility: 'hidden', limit: 1 })).map(
      (item) => item.id,
    ),
  ).toEqual([first.id])
  // Existing internal send workflows still see hidden conversations.
  expect((await store.listConversations('ws_inbox', { limit: 1 })).map((item) => item.id)).toEqual([
    first.id,
  ])
  expect(await store.getConversationView('ws_other', first.id)).toBeNull()
  expect(await store.listConversationViews('ws_other')).toEqual([])
  await store.setConversationView('ws_inbox', first.id, { hiddenAt: null }, at)
  expect((await store.getConversationView('ws_inbox', first.id))?.displayName).toBe('Маша')
  expect(
    (await store.listConversations('ws_inbox', { visibility: 'active', limit: 1 })).map(
      (item) => item.id,
    ),
  ).toEqual([first.id])
  expect(await store.listConversations('ws_other', { visibility: 'hidden', limit: 1 })).toEqual([])
  expect(
    (
      await store.listConversations('ws_inbox', {
        visibility: 'active',
        search: 'маша',
        limit: 1,
      })
    ).map((item) => item.id),
  ).toEqual([first.id])
  expect(
    (
      await store.listConversations('ws_inbox', {
        visibility: 'active',
        search: '7999000',
        limit: 1,
      })
    ).map((item) => item.id),
  ).toEqual([first.id])
  expect(
    await store.listConversations('ws_inbox', {
      visibility: 'active',
      search: 'несуществующее',
      limit: 1,
    }),
  ).toEqual([])

  const messages = await store.listMessages('ws_inbox', first.id, { limit: 10 })
  expect(messages.map((m) => m.id)).toEqual(['inm_1', 'inm_2'])
  // ISO in, ISO out: callers compare these strings with other ISO times.
  expect(messages[0]?.sentAt).toBe(at)
  expect((await store.getConversation('ws_inbox', first.id))?.lastMessageAt).toMatch(/T.*Z$/)
  expect(
    (
      await store.listMessages('ws_inbox', first.id, {
        limit: 10,
        before: '2026-11-11T10:01:00.000Z',
      })
    ).map((m) => m.id),
  ).toEqual(['inm_1'])
  await store.updateMessage('ws_inbox', 'inm_2', { status: 'failed', error: 'HTTP_400' })
  await store.updateConversation('ws_inbox', first.id, { deliveryFailed: true })
  expect((await store.listMessages('ws_inbox', first.id, { limit: 1 }))[0]?.status).toBe('failed')

  // Native overview and attention queues are exact, tenant-isolated and shared
  // by Memory and PostgreSQL (including hidden-before-limit behavior).
  const overdueAt = '2026-11-11T10:00:00.000Z'
  const summary = await store.summarizeConversations('ws_inbox', 'user_1', overdueAt)
  expect(summary).toMatchObject({
    total: 1,
    mine: 0,
    unassigned: 1,
    closed: 0,
    new: 0,
    needsReply: 1,
    highPriority: 1,
    problems: 1,
  })
  expect(await store.summarizeConversations('ws_other', 'user_1', overdueAt)).toEqual({
    total: 0,
    mine: 0,
    unassigned: 0,
    closed: 0,
    new: 0,
    needsReply: 0,
    highPriority: 0,
    problems: 0,
  })
  expect(await store.failedOutboundSinceLatest('ws_inbox', [first.id])).toEqual([first.id])
  expect(await store.failedOutboundSinceLatest('ws_other', [first.id])).toEqual([])
  for (const attention of ['reply', 'high', 'problems'] as const) {
    expect(
      (
        await store.listConversations('ws_inbox', {
          visibility: 'active',
          attention,
          overdueAt,
          limit: 1,
        })
      ).map((item) => item.id),
    ).toEqual([first.id])
  }
  expect(
    await store.listConversations('ws_inbox', {
      visibility: 'active',
      attention: 'new',
      limit: 10,
    }),
  ).toEqual([])
  // A subsequent actual message resolves the past failed-send incident.
  await store.updateConversation('ws_inbox', first.id, {
    lastMessageAt: '2026-11-11T10:02:00.000Z',
    lastDirection: 'out',
    deliveryFailed: false,
    needsHumanReply: false,
  })
  expect(await store.failedOutboundSinceLatest('ws_inbox', [first.id])).toEqual([])
  expect((await store.summarizeConversations('ws_inbox', 'user_1', overdueAt)).problems).toBe(0)
  expect((await store.summarizeConversations('ws_inbox', 'user_1', overdueAt)).needsReply).toBe(0)

  // Reading the thread cannot resolve an outstanding human response.
  await store.updateConversation('ws_inbox', first.id, { needsHumanReply: true, unreadCount: 0 })
  expect((await store.summarizeConversations('ws_inbox', 'user_1', overdueAt)).needsReply).toBe(1)
  expect(
    (
      await store.listConversations('ws_inbox', {
        attention: 'reply',
        visibility: 'active',
        limit: 10,
      })
    ).map((item) => item.id),
  ).toContain(first.id)
  await store.updateConversation('ws_inbox', first.id, { needsHumanReply: false })
  expect((await store.summarizeConversations('ws_inbox', 'user_1', overdueAt)).needsReply).toBe(0)

  // A newer hidden chat must not consume the result limit before the older
  // visible chat is selected. Verify PostgreSQL and Memory parity.
  const newer = await store.upsertConversation({
    ...candidate,
    id: 'inc_newer',
    externalChatId: '79990001123',
    title: 'Борис',
    lastMessageAt: '2026-11-11T11:00:00.000Z',
  })
  await store.setConversationView(
    'ws_inbox',
    newer.id,
    { hiddenAt: '2026-11-11T12:00:00.000Z' },
    at,
  )
  expect(
    (await store.listConversations('ws_inbox', { visibility: 'active', limit: 1 })).map(
      (item) => item.id,
    ),
  ).toEqual([first.id])
  expect(
    (await store.listConversations('ws_inbox', { visibility: 'hidden', limit: 1 })).map(
      (item) => item.id,
    ),
  ).toEqual([newer.id])
  expect((await store.listConversations('ws_inbox', { limit: 1 })).map((item) => item.id)).toEqual([
    newer.id,
  ])

  expect(await store.deleteChannel('ws_other', 'inch_1')).toBe(false)
  expect(await store.deleteChannel('ws_inbox', 'inch_1')).toBe(true)
  expect(await store.getConversation('ws_inbox', first.id)).toBeNull()

  expect(await store.getBotSettings('ws_inbox')).toBeNull()
  await store.saveBotSettings(
    'ws_inbox',
    { enabled: true, name: 'Бот' },
    '2026-11-11T10:00:00.000Z',
  )
  await store.saveBotSettings(
    'ws_inbox',
    { enabled: false, name: 'Бот' },
    '2026-11-11T11:00:00.000Z',
  )
  expect(await store.getBotSettings('ws_inbox')).toEqual({ enabled: false, name: 'Бот' })
}

describe('inbox store', () => {
  it('memory store keeps the contract', async () => {
    await contract(new MemoryInboxStore())
  })

  it('postgres store keeps the same contract', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.insert(s.workspaces).values({
        id: 'ws_inbox',
        name: 'Inbox',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await contract(new DrizzleInboxStore(pg.db as never))
    } finally {
      await pg.close()
    }
  })
})
