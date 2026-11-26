/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory fakes of the repository contract */
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { WorkspaceRepository } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import type { LabelInboxRecipient } from './wazzup-label-inbox'
import { WazzupLabelMessaging, WazzupLabelMessagingError } from './wazzup-label-messaging'
import { WazzupLabelMessageStore, parseWazzupLabelMessageAdd } from './wazzup-label-messages'
import { WazzupLabelEventStore, parseWazzupLabelChannel } from './wazzup-label-event-state'
import type { WazzupLabelConfig } from './wazzup-label-oauth'

const W = 'ws_label_test'
const SRC = 'conn_label_test'
const CHANNEL = '5f3f029a-8e76-4203-9434-fd490f8db848'
const REQUEST = '7f3f029a-8e76-4203-9434-fd490f8db850'
const NOW = new Date('2026-11-15T17:00:00.000Z')
const KEY = Buffer.alloc(32, 23).toString('base64')
const config: WazzupLabelConfig = {
  clientId: 'a14325c0-97c0-43dd-917e-f0ad7460b6a9',
  redirectUri: 'https://aera-platform.ru/api/connect/callback/wazzup',
  partnerEmail: 'test@example.com',
  partnerPassword: 'test-secret',
}
const address: LabelInboxRecipient = {
  sourceConnectionId: SRC,
  channelId: CHANNEL,
  chatId: '79990001122',
  chatType: 'whatsapp',
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

function fixture(
  options: {
    expired?: boolean
    inactive?: boolean
    disconnected?: boolean
    invalidProvider?: boolean
  } = {},
) {
  let credentials = {
    accessToken: 'customer-access',
    refreshToken: 'customer-refresh',
    expiresAt: options.expired ? '2026-11-15T16:59:00.000Z' : '2026-11-15T18:00:00.000Z',
    webhookSecret: 'stored-original-secret',
  }
  const calls: Array<{ url: string; method: string; authorization: string; body: string }> = []
  const docs = new Map<string, any>()
  const repo = {
    workspaceId: W,
    listConnections: async () => [
      {
        id: SRC,
        workspaceId: W,
        providerKey: 'wazzup_label',
        health: { status: options.disconnected ? 'disconnected' : 'healthy' },
      },
    ],
    getCredential: async () => ({ providerKey: 'wazzup_label' }),
    withCredentialLock: async (_name: string, fn: () => Promise<unknown>) => fn(),
    getWorkspaceDocument: async (collection: string, id: string) => docs.get(collection + ':' + id),
    listWorkspaceDocuments: async (collection: string) =>
      [...docs.values()].filter((d) => d.collection === collection),
    putWorkspaceDocument: async (d: any) => {
      docs.set(d.collection + ':' + d.id, d)
    },
    deleteWorkspaceDocument: async (collection: string, id: string) =>
      docs.delete(collection + ':' + id),
  }
  const runtime = {
    store: {
      forWorkspace: async (id: string) => {
        if (id !== W) throw new Error('WORKSPACE_NOT_FOUND')
        return repo
      },
    },
    vault: {
      get: async () => ({ ...credentials }),
      put: async (_repo: unknown, _ref: unknown, values: typeof credentials) => {
        credentials = { ...values }
      },
    },
  } as unknown as IntegrationRuntime
  const provider = (async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = String(target)
    const method = init?.method ?? 'GET'
    const authorization = String(new Headers(init?.headers).get('authorization') ?? '')
    calls.push({ url, method, authorization, body: String(init?.body ?? '') })
    if (url.endsWith('/v2/oauth/token'))
      return json({
        data: {
          access_token: 'refreshed-customer',
          refresh_token: 'refreshed-refresh',
          expires_in: 3600,
          token_type: 'Bearer',
        },
      })
    if (url.endsWith('/v2/messages'))
      return options.invalidProvider
        ? new Response('<private>', { status: 201, headers: { 'content-type': 'text/html' } })
        : json({ data: { request_id: REQUEST } }, 201)
    throw new Error('White Label-only channel discovery must not be called')
  }) as typeof fetch
  const messaging = new WazzupLabelMessaging(runtime, config, KEY, provider, () => NOW)
  const seed = async () => {
    const receipt = {
      event: 'message.add',
      data: [
        {
          message_id: 'a14325c0-97c0-43dd-917e-f0ad7460b6a9',
          channel_id: CHANNEL,
          direction: 'inbound',
          timestamp: NOW.getTime(),
          text: 'PRIVATE WHATSAPP',
          recipient: {
            chat_type: 'whatsapp',
            chat_id: '79990001122',
          },
        },
      ],
      meta: {
        idempotency_key: '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
        timestamp: Math.floor(NOW.getTime() / 1000),
      },
    }
    const messages = new WazzupLabelMessageStore(KEY)
    await messages.append(
      repo as unknown as WorkspaceRepository,
      SRC,
      parseWazzupLabelMessageAdd(receipt, NOW),
      NOW,
    )
    if (options.inactive) {
      const status = {
        event: 'channel.status_update',
        data: [{ channel_id: CHANNEL, status: 'init', reason: 'qr' }],
        meta: {
          idempotency_key: 'a64d1d62-f058-4ae9-8415-218ccf3f78a0',
          timestamp: Math.floor(NOW.getTime() / 1000),
        },
      }
      await new WazzupLabelEventStore(KEY).channels(
        repo as unknown as WorkspaceRepository,
        SRC,
        parseWazzupLabelChannel(status, NOW),
        NOW,
      )
    }
  }
  return { messaging, calls, seed, credentials: () => credentials }
}

describe('Wazzup Label OAuth customer messaging with signed source provenance', () => {
  it('lists only signed inbound channels and sends to their exact recipients without White Label APIs', async () => {
    const t = fixture()
    await t.seed()
    expect(await t.messaging.channels(W, SRC)).toEqual([
      { id: CHANNEL, transport: 'whatsapp', name: 'Wazzup Label', active: true },
    ])
    expect(await t.messaging.canSend(W, address)).toBe(true)
    expect(await t.messaging.canSend(W, { ...address, chatId: '79990001123' })).toBe(false)
    expect(await t.messaging.send(W, address, 'Hello', REQUEST)).toBe(REQUEST)
    const sends = t.calls.filter((call) => call.method === 'POST')
    expect(sends).toHaveLength(1)
    expect(sends[0]?.authorization).toBe('Bearer customer-access')
    expect(JSON.parse(sends[0]!.body)).toEqual({
      channel_id: CHANNEL,
      recipient: { chat_type: 'whatsapp', chat_id: '79990001122' },
      ext_message_id: REQUEST,
      text: 'Hello',
    })
    expect(t.calls.every((call) => !call.url.includes('/v2/channels'))).toBe(true)
  })

  it('sends one attachment or text, quotes by message id, and refuses text plus a file', async () => {
    const t = fixture()
    await t.seed()
    const file = 'https://files.aera-platform.ru/invoice.pdf'
    const quoted = 'a14325c0-97c0-43dd-917e-f0ad7460b6a9'
    expect(await t.messaging.send(W, address, '', REQUEST, { contentUri: file })).toBe(REQUEST)
    expect(await t.messaging.send(W, address, 'Да', REQUEST, { quotedMessageId: quoted })).toBe(
      REQUEST,
    )
    const bodies = t.calls.filter((call) => call.method === 'POST').map((c) => JSON.parse(c.body))
    expect(bodies[0]).toMatchObject({ content_uri: file })
    expect(bodies[0]).not.toHaveProperty('text')
    expect(bodies[1]).toMatchObject({ text: 'Да', quoted_message_id: quoted })
    // Payload limits (checklist 23): never text and a file together, never an empty message.
    for (const attempt of [
      () => t.messaging.send(W, address, 'и текст', REQUEST, { contentUri: file }),
      () => t.messaging.send(W, address, '', REQUEST, { contentUri: 'http://insecure/file' }),
      () => t.messaging.send(W, address, '', REQUEST),
      () => t.messaging.send(W, address, 'x', REQUEST, { quotedMessageId: 'nope' }),
    ])
      await expect(attempt()).rejects.toBeInstanceOf(WazzupLabelMessagingError)
    expect(t.calls.filter((call) => call.method === 'POST')).toHaveLength(2)
  })

  it('rejects channel init, mismatched recipient/tenant and disconnected source without provider writes', async () => {
    const t = fixture({ inactive: true })
    await t.seed()
    expect(await t.messaging.canSend(W, address)).toBe(false)
    await expect(t.messaging.send(W, address, 'Hello', REQUEST)).rejects.toMatchObject({
      reason: 'inactive',
    })
    await expect(
      t.messaging.send(W, { ...address, chatId: '../victim' }, 'Hello', REQUEST),
    ).rejects.toBeInstanceOf(WazzupLabelMessagingError)
    await expect(
      t.messaging.send(W, { ...address, chatType: 'telegram' }, 'Hello', REQUEST),
    ).rejects.toMatchObject({ reason: 'inactive' })
    await expect(t.messaging.send('ws_other', address, 'Hello', REQUEST)).rejects.toBeInstanceOf(
      WazzupLabelMessagingError,
    )
    expect(t.calls).toHaveLength(0)
    const removed = fixture({ disconnected: true })
    await removed.seed()
    expect(await removed.messaging.canSend(W, address)).toBe(false)
    expect(removed.calls).toHaveLength(0)
  })

  it('refreshes expired customer OAuth token under lock before POST, retaining webhook secret', async () => {
    const t = fixture({ expired: true })
    await t.seed()
    expect(await t.messaging.canSend(W, address)).toBe(true)
    await t.messaging.send(W, address, 'Hello', REQUEST)
    expect(t.calls[0]?.url).toBe('https://tech.wazzup24.com/v2/oauth/token')
    expect(t.calls[0]?.authorization).toMatch(/^Basic /)
    expect(t.calls[1]?.authorization).toBe('Bearer refreshed-customer')
    expect(t.credentials().webhookSecret).toBe('stored-original-secret')
    expect(t.credentials().refreshToken).toBe('refreshed-refresh')
  })

  it('rejects malformed provider message responses without inventing delivery', async () => {
    const t = fixture({ invalidProvider: true })
    await t.seed()
    await expect(t.messaging.send(W, address, 'Hello', REQUEST)).rejects.toBeInstanceOf(
      WazzupLabelMessagingError,
    )
    expect(t.calls).toHaveLength(1)
  })
})

// ── Partner API v2 (checklist 06–14, 16, 19–21, 23, 28–32, 37, 39), recorded responses ──────

const CH2 = '6f3f029a-8e76-4203-9434-fd490f8db849'
const MSG = 'b14325c0-97c0-43dd-917e-f0ad7460b6a1'

function partner(routes: Record<string, (body: any, url: URL) => Response>) {
  const calls: Array<{ method: string; path: string; query: string; body: any; auth: string }> = []
  const repo = {
    workspaceId: W,
    listConnections: async () => [
      { id: SRC, workspaceId: W, providerKey: 'wazzup_label', health: { status: 'healthy' } },
    ],
    getCredential: async () => ({ providerKey: 'wazzup_label' }),
    withCredentialLock: async (_name: string, fn: () => Promise<unknown>) => fn(),
  }
  const runtime = {
    store: { forWorkspace: async () => repo },
    vault: {
      get: async () => ({ accessToken: 'customer-access', expiresAt: '2026-11-15T18:00:00.000Z' }),
    },
  } as unknown as IntegrationRuntime
  const provider = (async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(target))
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : null
    calls.push({
      method,
      path: url.pathname,
      query: url.search,
      body,
      auth: String(new Headers(init?.headers).get('authorization')),
    })
    const handler = routes[`${method} ${url.pathname}`]
    if (!handler) throw new Error(`unexpected ${method} ${url.pathname}`)
    return handler(body, url)
  }) as typeof fetch
  return { api: new WazzupLabelMessaging(runtime, config, KEY, provider, () => NOW), calls }
}

describe('Wazzup Label partner API client', () => {
  it('lists, creates, reads, reinits and deletes channels with the customer Bearer', async () => {
    const { api, calls } = partner({
      'GET /v2/channels': () =>
        json({
          data: [
            { channel_id: CHANNEL, transport: 'whatsapp', name: 'Продажи', status: 'active' },
            { channel_id: CH2, transport: 'telegram', state: 'waitForPassword' },
            { channel_id: 'not-a-uuid', transport: 'whatsapp' },
          ],
        }),
      'POST /v2/channels': (body) =>
        json({ data: { channel_id: CH2, transport: body.transport, status: 'qr_idle' } }, 201),
      [`GET /v2/channels/${CH2}`]: () =>
        json({ data: { channel_id: CH2, transport: 'whatsapp', status: 'init' } }),
      [`POST /v2/channels/${CH2}/reinit`]: () => new Response(null, { status: 204 }),
      [`DELETE /v2/channels/${CH2}`]: () => new Response(null, { status: 204 }),
    })
    expect(await api.listChannels(W, SRC)).toEqual([
      { id: CHANNEL, transport: 'whatsapp', name: 'Продажи', status: 'active' },
      { id: CH2, transport: 'telegram', name: null, status: 'wait_for_password' },
    ])
    expect(await api.createChannel(W, SRC, 'whatsapp', 'Офис')).toMatchObject({
      id: CH2,
      status: 'qr_idle',
    })
    expect((await api.getChannel(W, SRC, CH2)).status).toBe('init')
    await api.reinitChannel(W, SRC, CH2)
    await api.deleteChannel(W, SRC, CH2, true)
    await api.deleteChannel(W, SRC, CH2, false)
    expect(calls.every((call) => call.auth === 'Bearer customer-access')).toBe(true)
    expect(
      calls.find((call) => call.method === 'POST' && call.path === '/v2/channels')?.body,
    ).toEqual({ transport: 'whatsapp', name: 'Офис' })
    expect(calls.filter((call) => call.method === 'DELETE').map((call) => call.query)).toEqual([
      '?delete_chats=true',
      '?delete_chats=false',
    ])
    // An unsupported transport or a malformed ID never reaches the provider.
    await expect(api.createChannel(W, SRC, 'fax', null)).rejects.toMatchObject({
      reason: 'validation',
    })
    await expect(api.reinitChannel(W, SRC, '../accounts')).rejects.toMatchObject({
      reason: 'validation',
    })
  })

  it('sends a 2FA password and asks for a pairing code without keeping either', async () => {
    const { api, calls } = partner({
      [`POST /v2/channels/${CH2}/auth/2fa`]: () => json({ data: {} }),
      [`POST /v2/channels/${CH2}/pairing-code`]: () => json({ data: { code: 'K7QX-M2PD' } }),
    })
    await api.channelPassword(W, SRC, CH2, 'cloud-password')
    expect(await api.pairingCode(W, SRC, CH2, '79990001122')).toBe('K7QX-M2PD')
    expect(calls.map((call) => call.body)).toEqual([
      { password: 'cloud-password' },
      { phone: '79990001122' },
    ])
    await expect(api.pairingCode(W, SRC, CH2, '+7 999')).rejects.toMatchObject({
      reason: 'validation',
    })
  })

  it('syncs users idempotently by id and sets roles through settings', async () => {
    let remote = [
      { id: 'usr_owner', name: 'Старое имя' },
      { id: 'usr_left', name: 'Ушёл' },
    ]
    const { api, calls } = partner({
      'GET /v2/users': () => json({ data: remote }),
      'POST /v2/users': (body) => {
        remote = [...remote, ...body.data]
        return json({ data: body.data }, 201)
      },
      'PATCH /v2/users': (body) => {
        remote = remote.map((user) => body.data.find((item: any) => item.id === user.id) ?? user)
        return json({ data: body.data })
      },
      'DELETE /v2/users/usr_left': () => {
        remote = remote.filter((user) => user.id !== 'usr_left')
        return new Response(null, { status: 204 })
      },
      'PATCH /v2/settings': (body) => json({ data: body.data }),
      'GET /v2/settings': () =>
        json({
          data: {
            user_roles: [
              { user_id: 'usr_owner', role: 'manager' },
              { user_id: 'usr_rep', role: 'seller' },
              { user_id: 'usr_x', role: 'superuser' },
            ],
          },
        }),
    })
    const team = [
      { id: 'usr_owner', name: 'Мария Иванова' },
      { id: 'usr_rep', name: 'Пётр' },
    ]
    expect(await api.syncUsers(W, SRC, team)).toEqual({ added: 1, renamed: 1, removed: 1 })
    // The same list again: nothing to add, rename or remove.
    expect(await api.syncUsers(W, SRC, team)).toEqual({ added: 0, renamed: 0, removed: 0 })
    expect(calls.filter((call) => call.method !== 'GET')).toHaveLength(3)
    await api.setUserRoles(W, SRC, [
      { userId: 'usr_owner', role: 'manager' },
      { userId: 'usr_rep', role: 'seller' },
    ])
    expect(calls.at(-1)?.body).toEqual({
      data: {
        user_roles: [
          { user_id: 'usr_owner', role: 'manager' },
          { user_id: 'usr_rep', role: 'seller' },
        ],
      },
    })
    expect(Object.fromEntries(await api.userRoles(W, SRC))).toEqual({
      usr_owner: 'manager',
      usr_rep: 'seller',
    })
  })

  it('opens the chats window for global and card scopes and frames only the provider domain', async () => {
    let url = 'https://app.wazzup24.com/iframe/chats?token=frame'
    const { api, calls } = partner({
      'POST /v2/iframe-links/chats': () => json({ data: { url } }),
    })
    expect(
      await api.chatsLink(W, SRC, { user: { id: 'usr_rep', name: 'Пётр' }, scope: 'global' }),
    ).toBe(url)
    await api.chatsLink(W, SRC, {
      user: { id: 'usr_rep', name: 'Пётр' },
      scope: 'card',
      chat: { chatType: 'whatsapp', chatId: '79990001122' },
    })
    expect(calls.map((call) => call.body)).toEqual([
      { user: { id: 'usr_rep', name: 'Пётр' }, scope: 'global' },
      {
        user: { id: 'usr_rep', name: 'Пётр' },
        scope: 'card',
        filter: [{ chat_type: 'whatsapp', chat_id: '79990001122' }],
      },
    ])
    url = 'https://evil.example/wazzup24.com/'
    await expect(
      api.chatsLink(W, SRC, { user: { id: 'usr_rep', name: 'Пётр' }, scope: 'global' }),
    ).rejects.toMatchObject({ reason: 'provider' })
    await expect(
      api.chatsLink(W, SRC, { user: { id: 'usr_rep', name: 'Пётр' }, scope: 'card' }),
    ).rejects.toMatchObject({ reason: 'validation' })
  })

  it('opens Wazzup’s own channels window as the fallback to the channels API', async () => {
    const { api, calls } = partner({
      'POST /v2/iframe-links/channels': () =>
        json({ data: { url: 'https://app.wazzup24.com/iframe/channels?t=1' } }),
      'GET /v2/channels': () => json({ error: 'label' }, 403),
    })
    await expect(api.listChannels(W, SRC)).rejects.toMatchObject({ reason: 'forbidden' })
    expect(await api.channelsLink(W, SRC, { id: 'usr_owner', name: 'Мария' })).toBe(
      'https://app.wazzup24.com/iframe/channels?t=1',
    )
    expect(calls.at(-1)?.body).toEqual({
      user: { id: 'usr_owner', name: 'Мария' },
      scope: 'global',
      options: { channels_management: true },
    })
  })

  it('reads the unanswered counter (unknown stays null) and resets it for one chat', async () => {
    let counter: unknown = { counter: 3, type: 'red' }
    const { api, calls } = partner({
      'GET /v2/counters/unanswered/usr_rep': () => json({ data: counter }),
      'DELETE /v2/chats/unanswered': () => new Response(null, { status: 204 }),
    })
    expect(await api.unansweredCount(W, SRC, 'usr_rep')).toEqual({ count: 3, kind: 'red' })
    counter = {}
    expect(await api.unansweredCount(W, SRC, 'usr_rep')).toEqual({ count: null, kind: null })
    await api.resetUnanswered(W, SRC, { channelId: CHANNEL, chatType: 'whatsapp', chatId: '7999' })
    expect(calls.at(-1)?.body).toEqual({
      data: [{ channel_id: CHANNEL, chat_type: 'whatsapp', chat_id: '7999' }],
    })
  })

  it('edits and deletes a message, and tells 400/401/403/404/429 apart', async () => {
    const statuses = [400, 401, 403, 404, 422, 429, 500]
    let next = 0
    const { api, calls } = partner({
      [`PATCH /v2/messages/${MSG}`]: () => json({ data: {} }),
      [`DELETE /v2/messages/${MSG}`]: () => new Response(null, { status: 204 }),
      'GET /v2/channels': () => json({ error: 'private provider text' }, statuses[next++]!),
    })
    await api.editMessage(W, SRC, MSG, 'Исправленный текст')
    await api.deleteMessage(W, SRC, MSG)
    expect(calls.map((call) => [call.method, call.body])).toEqual([
      ['PATCH', { text: 'Исправленный текст' }],
      ['DELETE', null],
    ])
    const reasons: string[] = []
    for (let attempt = 0; attempt < statuses.length; attempt += 1)
      await api.listChannels(W, SRC).catch((error: WazzupLabelMessagingError) => {
        reasons.push(error.reason)
        expect(error.message).not.toContain('private')
      })
    expect(reasons).toEqual([
      'validation',
      'unavailable',
      'forbidden',
      'not_found',
      'validation',
      'rate_limited',
      'provider',
    ])
  })
})
