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
