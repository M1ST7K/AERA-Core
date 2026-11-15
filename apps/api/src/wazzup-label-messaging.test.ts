import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it } from 'vitest'
import type { LabelInboxRecipient } from './wazzup-label-inbox'
import { WazzupLabelMessaging, WazzupLabelMessagingError } from './wazzup-label-messaging'
import type { WazzupLabelConfig } from './wazzup-label-oauth'

const W = 'ws_label_test'
const SRC = 'conn_label_test'
const CHANNEL = '5f3f029a-8e76-4203-9434-fd490f8db848'
const OTHER = '6f3f029a-8e76-4203-9434-fd490f8db849'
const REQUEST = '7f3f029a-8e76-4203-9434-fd490f8db850'
const NOW = new Date('2026-11-15T17:00:00.000Z')
const config: WazzupLabelConfig = {
  clientId: 'a14325c0-97c0-43dd-917e-f0ad7460b6a9',
  redirectUri: 'https://aera-platform.ru/api/connect/callback/wazzup',
  partnerEmail: 'test@example.com',
  partnerPassword: 'test-secret',
}
const address: LabelInboxRecipient = {
  sourceConnectionId: SRC, channelId: CHANNEL, chatId: '79990001122', chatType: 'whatsapp',
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

function fixture(options: { expired?: boolean; inactive?: boolean; disconnected?: boolean } = {}) {
  let credentials = {
    accessToken: 'customer-access',
    refreshToken: 'customer-refresh',
    expiresAt: options.expired ? '2026-11-15T16:59:00.000Z' : '2026-11-15T18:00:00.000Z',
    webhookSecret: 'stored-original-secret',
  }
  const calls: Array<{ url: string; method: string; authorization: string; body: string }> = []
  const repo = {
    workspaceId: W,
    listConnections: async () => [{
      id: SRC, workspaceId: W, providerKey: 'wazzup_label',
      health: { status: options.disconnected ? 'disconnected' : 'healthy' },
    }],
    getCredential: async () => ({ providerKey: 'wazzup_label' }),
    withCredentialLock: async (_name: string, fn: () => Promise<string>) => fn(),
  }
  const runtime = {
    store: { forWorkspace: async (id: string) => {
      if (id !== W) throw new Error('WORKSPACE_NOT_FOUND')
      return repo
    } },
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
      return json({ data: { access_token: 'refreshed-customer', refresh_token: 'refreshed-refresh',
        expires_in: 3600, token_type: 'Bearer' } })
    if (url.endsWith('/v2/channels'))
      return json({ data: [
        { channel_id: CHANNEL, transport: 'whatsapp', name: 'Business WhatsApp',
          state: options.inactive ? 'init' : 'active', status: options.inactive ? 'init' : 'active' },
        { channel_id: OTHER, transport: 'telegram', name: 'Telegram account',
          state: 'disabled', status: 'disabled' },
      ] })
    if (url.endsWith('/v2/messages'))
      return json({ data: { request_id: REQUEST } }, 201)
    throw new Error('unrecognized fixed provider URL')
  }) as typeof fetch
  const messaging = new WazzupLabelMessaging(runtime, config, provider, () => NOW)
  return { messaging, calls, credentials: () => credentials }
}

describe('Wazzup Label OAuth customer messaging', () => {
  it('lists actual channels, distinguishes inactive channels and sends only exact encrypted recipient', async () => {
    const t = fixture()
    expect(await t.messaging.channels(W, SRC)).toEqual([
      { id: CHANNEL, transport: 'whatsapp', name: 'Business WhatsApp', active: true },
      { id: OTHER, transport: 'telegram', name: 'Telegram account', active: false },
    ])
    expect(await t.messaging.canSend(W, address)).toBe(true)
    expect(await t.messaging.canSend(W, { ...address, channelId: OTHER })).toBe(false)
    expect(await t.messaging.send(W, address, 'Hello', REQUEST)).toBe(REQUEST)
    const sends = t.calls.filter((call) => call.method === 'POST')
    expect(sends).toHaveLength(1)
    expect(sends[0]?.authorization).toBe('Bearer customer-access')
    expect(JSON.parse(sends[0]!.body)).toEqual({
      channel_id: CHANNEL,
      recipient: { chat_type: 'whatsapp', chat_id: '79990001122' },
      ext_message_id: REQUEST, text: 'Hello',
    })
    expect(t.calls.every((call) => call.url.startsWith('https://tech.wazzup24.com/v2/'))).toBe(true)
    expect((await t.messaging.channels(W, SRC))[0]?.active).toBe(true)
  })

  it('rejects inactive, mismatched, removed, foreign and malformed recipients without sending', async () => {
    const t = fixture({ inactive: true })
    expect(await t.messaging.canSend(W, address)).toBe(false)
    await expect(t.messaging.send(W, address, 'Hello', REQUEST)).rejects.toMatchObject({ reason: 'inactive' })
    await expect(t.messaging.send(W, { ...address, chatId: '../victim' }, 'Hello', REQUEST))
      .rejects.toBeInstanceOf(WazzupLabelMessagingError)
    await expect(t.messaging.send(W, { ...address, chatType: 'telegram' }, 'Hello', REQUEST))
      .rejects.toMatchObject({ reason: 'inactive' })
    await expect(t.messaging.send('ws_other', address, 'Hello', REQUEST))
      .rejects.toBeInstanceOf(WazzupLabelMessagingError)
    expect(t.calls.filter((call) => call.url.endsWith('/v2/messages'))).toHaveLength(0)
    const removed = fixture({ disconnected: true })
    expect(await removed.messaging.canSend(W, address)).toBe(false)
    expect(removed.calls).toHaveLength(0)
  })

  it('refreshes expired OAuth tokens under lock and retains webhook secrets', async () => {
    const t = fixture({ expired: true })
    expect(await t.messaging.canSend(W, address)).toBe(true)
    expect(t.calls[0]?.url).toBe('https://tech.wazzup24.com/v2/oauth/token')
    expect(t.calls[0]?.authorization).toMatch(/^Basic /)
    expect(t.calls[1]?.authorization).toBe('Bearer refreshed-customer')
    expect(t.credentials().webhookSecret).toBe('stored-original-secret')
    expect(t.credentials().refreshToken).toBe('refreshed-refresh')
  })

  it('does not accept malformed or unbounded provider responses as connected', async () => {
    const t = fixture()
    const repo = {
      store: { forWorkspace: async () => ({
        listConnections: async () => [{ id: SRC, workspaceId: W, providerKey: 'wazzup_label', health: { status: 'healthy' } }],
      }) },
      vault: { get: async () => ({ accessToken: 'x', expiresAt: '2026-11-15T18:00:00Z' }) },
    } as unknown as IntegrationRuntime
    const broken = new WazzupLabelMessaging(repo, config,
      (async () => new Response('<private>', { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch,
      () => NOW)
    await expect(broken.channels(W, SRC)).rejects.toBeInstanceOf(WazzupLabelMessagingError)
    expect(t.calls).toHaveLength(0)
  })
})
