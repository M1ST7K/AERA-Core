/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory fakes of the repository contract */
import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AuthService } from '@aera/auth'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { registerWazzupLabelRoutes } from './wazzup-label-routes'
import { HttpError, type Env } from './http'
import { WAZZUP_LABEL_REDIRECT } from './wazzup-label-oauth'
import { WazzupLabelExchangeError } from './wazzup-label-token-http'

const WORKSPACE = 'ws_00000000-0000-4000-8000-000000000005'
const OTHER_WORKSPACE = 'ws_00000000-0000-4000-8000-000000000006'
const USER = 'usr_00000000-0000-4000-8000-000000000005'
const INTRUDER = 'usr_00000000-0000-4000-8000-000000000006'
const NOW = new Date('2026-11-13T17:00:00.000Z')
const cfg = {
  clientId: '00000000-0000-4000-8000-000000000001',
  redirectUri: WAZZUP_LABEL_REDIRECT,
  partnerEmail: 'example@partner.invalid',
  partnerPassword: 'fixture-no-real-credential',
}
const token = 'fixture-wazzup-customer-access'
const fixture = {
  id: 'contact-123',
  name: 'Private Contact Name',
  responsibleUserId: 'sales-1',
  contactData: [{ chatType: 'whatsapp', chatId: '79990001122' }],
  uri: '/api/v2/contacts/contact-123',
}

function setup(extra: Partial<Parameters<typeof registerWazzupLabelRoutes>[1]> = {}) {
  const connections = new Map<string, any>()
  const docs = new Map<string, any>()
  const vault = new Map<string, any>()
  const consumed = new Set<string>()
  const actor = { id: USER, role: 'owner' as 'owner' | 'member' }
  const workspace = { id: WORKSPACE }
  const repo = {
    workspaceId: WORKSPACE,
    getWorkspace: async () => ({ status: 'active' }),
    listConnections: async () => [...connections.values()],
    getConnection: async (id: string) => connections.get(id),
    listWorkspaceDocuments: async (collection: string) =>
      [...docs.values()].filter((d) => d.collection === collection),
    consumeOAuthState: async ({ nonceHash }: { nonceHash: string }) => {
      if (consumed.has(nonceHash)) return false
      consumed.add(nonceHash)
      return true
    },
    withCredentialLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
    putWorkspaceDocument: async (doc: any) => {
      if (doc.workspaceId !== WORKSPACE) throw new Error('tenant mismatch')
      docs.set(doc.collection + ':' + doc.id, doc)
    },
    getWorkspaceDocument: async (collection: string, id: string) => docs.get(collection + ':' + id),
    deleteWorkspaceDocument: async (collection: string, id: string) =>
      docs.delete(collection + ':' + id),
    createConnectionBundle: async ({ connection, credential }: any) => {
      if (connection.workspaceId !== WORKSPACE) throw new Error('tenant mismatch')
      connections.set(connection.id, connection)
      vault.set(connection.id, credential)
      return connection
    },
    deleteCredential: async (id: string) => {
      vault.delete(id)
    },
    saveConnection: async (connection: any) => {
      connections.set(connection.id, connection)
    },
    appendAudit: async () => undefined,
  }
  const runtime = {
    store: {
      listMemberships: async (userId: string) =>
        userId === actor.id
          ? [{ workspaceId: workspace.id, role: actor.role, status: 'active' }]
          : [],
      forWorkspace: async (workspaceId: string) => {
        if (workspaceId !== WORKSPACE) throw new Error('other workspace')
        return repo
      },
    },
    vault: {
      seal: (_ref: unknown, credentials: any) => ({ encrypted: 'fixture-envelope', credentials }),
      get: async (_repo: unknown, ref: { connectionId: string }) =>
        vault.get(ref.connectionId)?.credentials,
      put: async (_repo: unknown, ref: { connectionId: string }, credentials: any) => {
        const existing = vault.get(ref.connectionId)
        vault.set(ref.connectionId, { ...existing, credentials })
      },
    },
  } as unknown as IntegrationRuntime
  const auth = {
    resolveAccess: async (access: string) => ({
      userId: access === 'intruder-token' ? INTRUDER : USER,
    }),
  } as unknown as AuthService
  const exchange = vi.fn(async () => ({
    accessToken: token,
    refreshToken: 'fixture-rotating-refresh',
    expiresAt: '2026-11-13T18:00:00.000Z',
  }))
  const contacts = vi.fn(async () => [fixture])
  const subscribe = vi.fn(async () => [
    { event: 'message.add' as const, id: 'd6c04-7623-43ae-a024-7b36c4004c13' },
    { event: 'message.status_update' as const, id: 'b0a26-10d9-4d47-8cda-892c9b471a05' },
    { event: 'channel.status_update' as const, id: 'adf41f8b-33e4-4ef4-bb92-d2e7b0601255' },
    { event: 'messages_dump.status_update' as const, id: 'dbf4-07bd-4c24-942b-27d5c820c879' },
  ])
  const unsubscribe = vi.fn(async () => true)
  const reconcile = vi.fn(
    async (
      _accessToken: string,
      _callbackUrl: string,
      _callbackAuthorization: string,
      _saved: readonly { event: string; id: string }[],
    ) => [
      { event: 'message.add' as const, id: 'd6c04-7623-43ae-a024-7b36c4004c13' },
      { event: 'message.status_update' as const, id: 'b0a26-10d9-4d47-8cda-892c9b471a05' },
      { event: 'channel.status_update' as const, id: 'adf41f8b-33e4-4ef4-bb92-d2e7b0601255' },
      { event: 'messages_dump.status_update' as const, id: 'dbf4-07bd-4c24-942b-27d5c820c879' },
    ],
  )
  const app = new Hono<Env>().basePath('/v1')
  app.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status)
      : c.json({ error: { code: 'INTERNAL' } }, 500),
  )
  const labelRoutes = registerWazzupLabelRoutes(app, {
    auth,
    runtime,
    config: cfg,
    stateSecret: 'server-only-signed-state-secret-long-enough-xyz',
    credentialsKeyBase64: Buffer.alloc(32, 11).toString('base64'),
    now: () => NOW,
    exchange,
    contacts,
    subscribe,
    unsubscribe,
    reconcile,
    ...extra,
  })
  async function start(authorization = 'Bearer owner-token', workspaceId = WORKSPACE) {
    const response = await app.request(`/v1/workspaces/${workspaceId}/sources/wazzup-label/start`, {
      method: 'POST',
      headers: { authorization },
    })
    return response
  }
  async function complete(
    code: string,
    state: string,
    nonce: string,
    authorization = 'Bearer owner-token',
    workspaceId = WORKSPACE,
  ) {
    return app.request(`/v1/workspaces/${workspaceId}/sources/wazzup-label/complete`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ code, state, nonce }),
    })
  }
  return {
    start,
    complete,
    app,
    contacts,
    exchange,
    subscribe,
    unsubscribe,
    reconcile,
    docs,
    repo,
    vault,
    connections,
    actor,
    processPending: labelRoutes.processPending,
  }
}

describe('Wazzup Label HTTP owner OAuth through actual workspace repository contract', () => {
  it('consumes encrypted consent once, imports contacts encrypted, never claims working WhatsApp channel', async () => {
    const t = setup()
    const start = await t.start()
    expect(start.status).toBe(200)
    const body = (await start.json()) as { authorizeUrl: string; nonce: string }
    const state = new URL(body.authorizeUrl).searchParams.get('state')!
    const complete = await t.complete('single-use-provider-code', state, body.nonce)
    expect(complete.status).toBe(201)
    const result = (await complete.json()) as any
    expect(result).toMatchObject({
      workspaceId: WORKSPACE,
      contactsImported: 1,
      status: 'pending_channel',
    })
    expect(t.connections.size).toBe(1)
    expect([...t.connections.values()][0].health.status).toBe('degraded')
    expect(JSON.stringify([...t.docs.values()])).not.toContain('Private Contact Name')
    expect(JSON.stringify([...t.docs.values()])).not.toContain('79990001122')
    expect(
      await (
        await t.app.request(`/v1/workspaces/${WORKSPACE}/sources/wazzup-label/status`, {
          headers: { authorization: 'Bearer owner-token' },
        })
      ).json(),
    ).toMatchObject({
      connected: false,
      phase: 'pending_channel',
      contactsImported: 1,
    })
    expect(t.exchange).toHaveBeenCalledTimes(1)
    expect(t.contacts).toHaveBeenCalledWith(token)
    expect((await t.complete('again', state, body.nonce)).status).toBe(400)
  })

  it('rejects wrong actor/tenant and nonowner before exchanging a customer code', async () => {
    const t = setup()
    const start = (await (await t.start()).json()) as any
    const state = new URL(start.authorizeUrl).searchParams.get('state')!
    expect((await t.complete('code', state, start.nonce, 'Bearer intruder-token')).status).toBe(404)
    expect(
      (await t.complete('code', state, start.nonce, 'Bearer owner-token', OTHER_WORKSPACE)).status,
    ).toBe(404)
    t.actor.role = 'member'
    expect((await t.complete('code', state, start.nonce)).status).toBe(403)
    t.actor.role = 'owner'
    expect(t.exchange).not.toHaveBeenCalled()
    expect((await t.complete('code', state, start.nonce)).status).toBe(201)
  })

  it('does not create a connection if the provider read fails', async () => {
    const t = setup()
    t.contacts.mockRejectedValueOnce(new Error('provider failed'))
    const start = (await (await t.start()).json()) as any
    const state = new URL(start.authorizeUrl).searchParams.get('state')!
    const response = await t.complete('single-code', state, start.nonce)
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(t.connections.size).toBe(0)
    expect(t.vault.size).toBe(0)
  })

  it('returns a safe owner-only reason for rejected token exchange, never creating a source', async () => {
    const t = setup()
    const started = (await (await t.start()).json()) as { authorizeUrl: string; nonce: string }
    const state = new URL(started.authorizeUrl).searchParams.get('state')!
    t.exchange.mockRejectedValueOnce(new WazzupLabelExchangeError('partner_access'))
    const response = await t.complete('single-use-code', state, started.nonce)
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: { code: 'WAZZUP_LABEL_PARTNER_ACCESS_REJECTED' },
    })
    expect(t.connections.size).toBe(0)
    expect(t.vault.size).toBe(0)
    expect(t.contacts).not.toHaveBeenCalled()
    expect(t.subscribe).not.toHaveBeenCalled()
  })

  it('maps only bounded response errors through authenticated owner route', async () => {
    const cases = [
      ['unexpected_status', 'WAZZUP_LABEL_HTTP_UNEXPECTED'],
      ['invalid_media_type', 'WAZZUP_LABEL_MEDIA_INVALID'],
      ['invalid_json', 'WAZZUP_LABEL_JSON_INVALID'],
      ['invalid_grant', 'WAZZUP_LABEL_GRANT_INVALID'],
      ['response_too_large', 'WAZZUP_LABEL_RESPONSE_TOO_LARGE'],
    ] as const
    for (const [reason, code] of cases) {
      const t = setup()
      const started = (await (await t.start()).json()) as { authorizeUrl: string; nonce: string }
      const state = new URL(started.authorizeUrl).searchParams.get('state')!
      t.exchange.mockRejectedValueOnce(new WazzupLabelExchangeError(reason))
      const reply = await t.complete('one-use', state, started.nonce)
      expect(reply.status).toBe(502)
      expect(await reply.json()).toEqual({ error: { code } })
      expect(t.connections.size).toBe(0)
      expect(t.vault.size).toBe(0)
      expect(t.contacts).not.toHaveBeenCalled()
      expect(t.subscribe).not.toHaveBeenCalled()
    }
  })

  it('rejects spoofed webhook authorization and activates WhatsApp only on authenticated inbound delivery', async () => {
    const t = setup()
    const start = (await (await t.start()).json()) as any
    const state = new URL(start.authorizeUrl).searchParams.get('state')!
    const response = await t.complete('code', state, start.nonce)
    expect(response.status).toBe(201)
    const { connectionId } = (await response.json()) as { connectionId: string }
    const url = `/v1/webhooks/wazzup-label/${WORKSPACE}/${connectionId}`
    const incoming = {
      event: 'message.add',
      data: [
        {
          message_id: 'a14325c0-97c0-43dd-917e-f0ad7460b6a9',
          channel_id: '5f3f029a-8e76-4203-9434-fd490f8db848',
          direction: 'inbound',
          timestamp: NOW.getTime(),
          text: 'PRIVATE WHATSAPP TEXT',
          recipient: { chat_type: 'whatsapp', chat_id: '79990001122' },
        },
      ],
      meta: {
        idempotency_key: '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
        timestamp: Math.floor(NOW.getTime() / 1000),
      },
    }
    const fake = await t.app.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer invalid-secret' },
      body: JSON.stringify(incoming),
    })
    expect(fake.status).toBe(401)
    expect([...t.connections.values()][0].health.status).toBe('degraded')

    const secret = t.vault.get(connectionId).credentials.webhookSecret
    const authenticated = async () =>
      t.app.request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret },
        body: JSON.stringify(incoming),
      })
    expect((await authenticated()).status).toBe(200)
    expect((await authenticated()).status).toBe(200)
    expect([...t.connections.values()][0].health.status).toBe('degraded')
    await t.processPending(WORKSPACE, connectionId)
    expect([...t.connections.values()][0].health.status).toBe('healthy')
    const docsAsText = JSON.stringify([...t.docs.values()])
    expect(docsAsText).not.toContain('PRIVATE WHATSAPP TEXT')
    expect(docsAsText).not.toContain('79990001122')
    const status = await t.app.request(`/v1/workspaces/${WORKSPACE}/sources/wazzup-label/status`, {
      headers: { authorization: 'Bearer owner-token' },
    })
    expect(await status.json()).toMatchObject({ connected: true, phase: 'connected' })
    const msgs = await t.app.request(`/v1/workspaces/${WORKSPACE}/sources/wazzup-label/messages`, {
      headers: { authorization: 'Bearer owner-token' },
    })
    expect(msgs.status).toBe(200)
    const data = (await msgs.json()) as any
    expect(data.total).toBe(1)
    expect(data.items[0].text).toBe('PRIVATE WHATSAPP TEXT')
  })

  it.each(['telegram', 'max', 'viber', 'vk'] as const)(
    'accepts a verified %s inbound as proof of one working channel, without exposing message data',
    async (chatType) => {
      const t = setup()
      const started = (await (await t.start()).json()) as { authorizeUrl: string; nonce: string }
      const state = new URL(started.authorizeUrl).searchParams.get('state')!
      const response = await t.complete('one-use-code', state, started.nonce)
      expect(response.status).toBe(201)
      const { connectionId } = (await response.json()) as { connectionId: string }
      const authSecret = t.vault.get(connectionId).credentials.webhookSecret
      const url = `/v1/webhooks/wazzup-label/${WORKSPACE}/${connectionId}`
      const incoming = {
        event: 'message.add',
        data: [
          {
            message_id: 'a14325c0-97c0-43dd-917e-f0ad7460b6a9',
            channel_id: '5f3f029a-8e76-4203-9434-fd490f8db848',
            direction: 'inbound',
            timestamp: NOW.getTime(),
            text: 'SENSITIVE-MULTICHANNEL-MESSAGE',
            recipient: { chat_type: chatType, chat_id: 'channel-chat_1' },
          },
        ],
        meta: {
          idempotency_key: '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
          timestamp: Math.floor(NOW.getTime() / 1000),
        },
      }
      const deliver = async () =>
        t.app.request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + authSecret },
          body: JSON.stringify(incoming),
        })
      expect((await deliver()).status).toBe(200)
      expect((await deliver()).status).toBe(200)
      await t.processPending(WORKSPACE, connectionId)
      expect([...t.connections.values()][0].health.status).toBe('healthy')
      const encrypted = JSON.stringify([...t.docs.values()])
      expect(encrypted).not.toContain('SENSITIVE-MULTICHANNEL-MESSAGE')
      expect(encrypted).not.toContain('channel-chat_1')
      const status = await t.app.request(
        `/v1/workspaces/${WORKSPACE}/sources/wazzup-label/status`,
        { headers: { authorization: 'Bearer owner-token' } },
      )
      expect(await status.json()).toMatchObject({ connected: true, phase: 'connected' })
    },
  )

  it('persists authenticated channel and message status webhooks without faking a working channel', async () => {
    const t = setup()
    const first = (await (await t.start()).json()) as { authorizeUrl: string; nonce: string }
    const state = new URL(first.authorizeUrl).searchParams.get('state')!
    const linked = await t.complete('provider-code', state, first.nonce)
    expect(linked.status).toBe(201)
    const { connectionId } = (await linked.json()) as { connectionId: string }
    const secret = t.vault.get(connectionId).credentials.webhookSecret
    const target = '/v1/webhooks/wazzup-label/' + WORKSPACE + '/' + connectionId
    const send = (event: string, data: Record<string, unknown>, auth = 'Bearer ' + secret) =>
      t.app.request(target, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: JSON.stringify({
          event,
          data: [data],
          meta: {
            idempotency_key:
              event === 'channel.status_update'
                ? 'a64d1d62-f058-4ae9-8415-218ccf3f78a0'
                : '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
            timestamp: Math.floor(NOW.getTime() / 1000),
          },
        }),
      })
    const message = {
      message_id: 'a14325c0-97c0-43dd-917e-f0ad7460b6a9',
      request_id: null,
      status: 'read',
      reason: null,
    }
    const channel = {
      channel_id: '5f3f029a-8e76-4203-9434-fd490f8db848',
      status: 'disabled',
      reason: 'unauthorized',
    }
    const before = t.docs.size
    expect((await send('message.status_update', message, 'Bearer wrong-secret')).status).toBe(401)
    expect(t.docs.size).toBe(before)
    expect((await send('message.status_update', message)).status).toBe(200)
    expect((await send('message.status_update', message)).status).toBe(200)
    expect((await send('channel.status_update', channel)).status).toBe(200)
    expect((await send('channel.status_update', channel)).status).toBe(200)
    expect((await send('message.status_update', { ...message, status: 'untrusted' })).status).toBe(
      400,
    )
    await t.processPending(WORKSPACE, connectionId)
    expect([...t.connections.values()][0].health.status).toBe('degraded')
    expect(JSON.stringify([...t.docs.values()])).not.toContain(message.message_id)
    expect(JSON.stringify([...t.docs.values()])).not.toContain(channel.channel_id)
    const after = t.docs.size
    expect(after).toBe(before + 2)
    const status = await t.app.request(
      '/v1/workspaces/' + WORKSPACE + '/sources/wazzup-label/status',
      { headers: { authorization: 'Bearer owner-token' } },
    )
    expect(await status.json()).toMatchObject({ connected: false, phase: 'pending_channel' })
  })

  it('marks verified inbound channel unavailable on signed disable and restores only when active', async () => {
    const t = setup()
    const begun = (await (await t.start()).json()) as { authorizeUrl: string; nonce: string }
    const state = new URL(begun.authorizeUrl).searchParams.get('state')!
    const linked = await t.complete('code', state, begun.nonce)
    expect(linked.status).toBe(201)
    const { connectionId } = (await linked.json()) as { connectionId: string }
    const secret = t.vault.get(connectionId).credentials.webhookSecret
    const url = '/v1/webhooks/wazzup-label/' + WORKSPACE + '/' + connectionId
    const send = (event: string, data: Record<string, unknown>, webhookId: string) =>
      t.app.request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret },
        body: JSON.stringify({
          event,
          data: [data],
          meta: { idempotency_key: webhookId, timestamp: Math.floor(NOW.getTime() / 1000) },
        }),
      })
    const channelId = '5f3f029a-8e76-4203-9434-fd490f8db848'
    expect(
      (
        await send(
          'message.add',
          {
            message_id: 'a14325c0-97c0-43dd-917e-f0ad7460b6a9',
            channel_id: channelId,
            direction: 'inbound',
            timestamp: NOW.getTime(),
            text: 'PRIVATE TEXT',
            recipient: { chat_type: 'whatsapp', chat_id: '79990001122' },
          },
          '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
        )
      ).status,
    ).toBe(200)
    await t.processPending(WORKSPACE, connectionId)
    expect([...t.connections.values()][0].health.status).toBe('healthy')
    expect(
      (
        await send(
          'channel.status_update',
          {
            channel_id: channelId,
            status: 'disabled',
            reason: 'unauthorized',
          },
          'a64d1d62-f058-4ae9-8415-218ccf3f78a0',
        )
      ).status,
    ).toBe(200)
    await t.processPending(WORKSPACE, connectionId)
    expect([...t.connections.values()][0].health.status).toBe('degraded')
    expect(
      await (
        await t.app.request('/v1/workspaces/' + WORKSPACE + '/sources/wazzup-label/status', {
          headers: { authorization: 'Bearer owner-token' },
        })
      ).json(),
    ).toMatchObject({ connected: false, phase: 'pending_channel' })
    expect(
      (
        await send(
          'channel.status_update',
          {
            channel_id: channelId,
            status: 'active',
            reason: null,
          },
          'b8c35a32-7440-429f-b54b-0308d44bbb03',
        )
      ).status,
    ).toBe(200)
    await t.processPending(WORKSPACE, connectionId)
    expect([...t.connections.values()][0].health.status).toBe('healthy')
  })

  it('reconciles only a live owner-bound connection without exposing secrets', async () => {
    const t = setup()
    const initial = (await (await t.start()).json()) as { authorizeUrl: string; nonce: string }
    const signed = new URL(initial.authorizeUrl).searchParams.get('state')!
    const linked = await t.complete('code', signed, initial.nonce)
    const { connectionId } = (await linked.json()) as { connectionId: string }
    const route = '/v1/workspaces/' + WORKSPACE + '/sources/wazzup-label/webhooks/reconcile'
    expect(
      (
        await t.app.request(route, {
          method: 'POST',
          headers: { authorization: 'Bearer intruder-token' },
        })
      ).status,
    ).toBe(404)
    expect(t.reconcile).not.toHaveBeenCalled()
    const response = await t.app.request(route, {
      method: 'POST',
      headers: { authorization: 'Bearer owner-token' },
    })
    expect(response.status).toBe(200)
    const dto = (await response.json()) as any
    expect(dto.reconciled).toBe(true)
    expect(dto.events).toHaveLength(4)
    expect(JSON.stringify(dto)).not.toContain('Bearer')
    expect(t.reconcile).toHaveBeenCalledOnce()
    const args = t.reconcile.mock.calls[0]!
    expect(args[0]).toBe(token)
    expect(args[1]).toBe(
      'https://api.aera-platform.ru/v1/webhooks/wazzup-label/' + WORKSPACE + '/' + connectionId,
    )
    expect(args[2]).toBe('Bearer ' + t.vault.get(connectionId).credentials.webhookSecret)
    expect(JSON.parse(t.vault.get(connectionId).credentials.webhookSubscriptions)).toHaveLength(4)
  })

  it('preserves a refresh token rotated during external webhook reconciliation', async () => {
    const t = setup()
    const began = (await (await t.start()).json()) as { authorizeUrl: string; nonce: string }
    const state = new URL(began.authorizeUrl).searchParams.get('state')!
    const result = await t.complete('code', state, began.nonce)
    const { connectionId } = (await result.json()) as { connectionId: string }
    t.reconcile.mockImplementationOnce(async () => {
      const old = t.vault.get(connectionId)
      t.vault.set(connectionId, {
        ...old,
        credentials: {
          ...old.credentials,
          accessToken: 'new-access-from-messaging',
          refreshToken: 'new-refresh-from-messaging',
          expiresAt: '2026-11-13T19:00:00.000Z',
        },
      })
      return [
        { event: 'message.add' as const, id: 'd6c04-7623-43ae-a024-7b36c4004c13' },
        { event: 'message.status_update' as const, id: 'b0a26-10d9-4d47-8cda-892c9b471a05' },
        { event: 'channel.status_update' as const, id: 'adf41f8b-33e4-4ef4-bb92-d2e7b0601255' },
        { event: 'messages_dump.status_update' as const, id: 'dbf4-07bd-4c24-942b-27d5c820c879' },
      ]
    })
    const reply = await t.app.request(
      '/v1/workspaces/' + WORKSPACE + '/sources/wazzup-label/webhooks/reconcile',
      { method: 'POST', headers: { authorization: 'Bearer owner-token' } },
    )
    expect(reply.status).toBe(200)
    const saved = t.vault.get(connectionId).credentials
    expect(saved.accessToken).toBe('new-access-from-messaging')
    expect(saved.refreshToken).toBe('new-refresh-from-messaging')
    expect(JSON.parse(saved.webhookSubscriptions)).toHaveLength(4)
  })

  it('does not mark a QR/wait-for-password channel healthy after a verified inbound', async () => {
    const t = setup()
    const initial = (await (await t.start()).json()) as { authorizeUrl: string; nonce: string }
    const state = new URL(initial.authorizeUrl).searchParams.get('state')!
    const response = await t.complete('code', state, initial.nonce)
    const { connectionId } = (await response.json()) as { connectionId: string }
    const secret = t.vault.get(connectionId).credentials.webhookSecret
    const url = '/v1/webhooks/wazzup-label/' + WORKSPACE + '/' + connectionId
    const send = (body: object) =>
      t.app.request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret },
        body: JSON.stringify(body),
      })
    const channelId = '5f3f029a-8e76-4203-9434-fd490f8db848'
    expect(
      (
        await send({
          event: 'message.add',
          data: [
            {
              message_id: 'a14325c0-97c0-43dd-917e-f0ad7460b6a9',
              channel_id: channelId,
              direction: 'inbound',
              timestamp: NOW.getTime(),
              text: 'HELLO',
              recipient: { chat_type: 'whatsapp', chat_id: '79990001122' },
            },
          ],
          meta: {
            idempotency_key: '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
            timestamp: Math.floor(NOW.getTime() / 1000),
          },
        })
      ).status,
    ).toBe(200)
    await t.processPending(WORKSPACE, connectionId)
    expect([...t.connections.values()][0].health.status).toBe('healthy')
    expect(
      (
        await send({
          event: 'channel.status_update',
          data: [{ channel_id: channelId, status: 'init', reason: 'qr' }],
          meta: {
            idempotency_key: 'c69dff6c-e8c4-45f0-8f1b-55b965980c67',
            timestamp: Math.floor(NOW.getTime() / 1000),
          },
        })
      ).status,
    ).toBe(200)
    await t.processPending(WORKSPACE, connectionId)
    expect([...t.connections.values()][0].health.status).toBe('degraded')
  })

  it('owner can retrieve encrypted contacts and locally revoke all access', async () => {
    const t = setup()
    const start = (await (await t.start()).json()) as any
    const state = new URL(start.authorizeUrl).searchParams.get('state')!
    expect((await t.complete('single-code', state, start.nonce)).status).toBe(201)
    const url = `/v1/workspaces/${WORKSPACE}/sources/wazzup-label`
    const contacts = await t.app.request(url + '/contacts', {
      headers: { authorization: 'Bearer owner-token' },
    })
    expect(contacts.status).toBe(200)
    expect(((await contacts.json()) as any).items[0].name).toBe('Private Contact Name')
    const removed = await t.app.request(url + '/disconnect', {
      method: 'POST',
      headers: { authorization: 'Bearer owner-token' },
    })
    expect(removed.status).toBe(200)
    expect(t.vault.size).toBe(0)
    expect([...t.connections.values()][0].health.status).toBe('disconnected')
    const after = await t.app.request(url + '/contacts', {
      headers: { authorization: 'Bearer owner-token' },
    })
    expect(after.status).toBe(404)
    expect(
      (
        await t.app.request(url + '/status', {
          headers: { authorization: 'Bearer owner-token' },
        })
      ).status,
    ).toBe(200)
  })
})

describe('Wazzup Label partner routes (checklist 06–14, 28–32, 37, 39)', () => {
  const CHANNEL = '5f3f029a-8e76-4203-9434-fd490f8db848'
  const fakeApi = () => ({
    listChannels: vi.fn(async () => [
      { id: CHANNEL, transport: 'whatsapp', name: 'Продажи', status: 'wait_for_password' },
    ]),
    getChannel: vi.fn(async () => ({
      id: CHANNEL,
      transport: 'whatsapp',
      name: null,
      status: 'qr_idle',
    })),
    createChannel: vi.fn(async () => ({
      id: CHANNEL,
      transport: 'whatsapp',
      name: null,
      status: 'init',
    })),
    reinitChannel: vi.fn(async () => undefined),
    channelPassword: vi.fn(async () => undefined),
    pairingCode: vi.fn(async () => 'K7QX-M2PD'),
    deleteChannel: vi.fn(async () => undefined),
    syncUsers: vi.fn(async () => ({ added: 2, renamed: 0, removed: 0 })),
    userRoles: vi.fn(async () => new Map([[USER, 'manager' as const]])),
    setUserRoles: vi.fn(async () => undefined),
    chatsLink: vi.fn(async () => 'https://app.wazzup24.com/iframe/chats?token=frame'),
    channelsLink: vi.fn(async () => 'https://app.wazzup24.com/iframe/channels?token=frame'),
    unansweredCount: vi.fn(async () => ({ count: 2, kind: 'red' as const })),
    resetUnanswered: vi.fn(async () => undefined),
    editMessage: vi.fn(async () => undefined),
    deleteMessage: vi.fn(async () => undefined),
  })
  const members = async () => [
    { userId: USER, name: 'Мария', role: 'owner' as const },
    { userId: INTRUDER, name: 'Пётр', role: 'member' as const },
  ]
  const connectionIds = new Set<string>()
  async function connected() {
    connectionIds.clear()
    const api = fakeApi()
    const recipients = {
      read: async () => ({
        channels: [],
        conversations: [],
        messages: new Map(),
        recipients: new Map([
          [
            'wlconv_known',
            {
              sourceConnectionId: [...connectionIds][0] ?? '',
              channelId: CHANNEL,
              chatId: '79990001122',
              chatType: 'whatsapp' as const,
            },
          ],
        ]),
      }),
    }
    const t = setup({ api: api as never, members, recipients })
    const first = (await (await t.start()).json()) as { authorizeUrl: string; nonce: string }
    const state = new URL(first.authorizeUrl).searchParams.get('state')!
    const linked = await t.complete('provider-code', state, first.nonce)
    const body = (await linked.json()) as { connectionId: string; usersSynced: boolean }
    connectionIds.add(body.connectionId)
    const call = (method: string, path: string, payload?: unknown, auth = 'Bearer owner-token') =>
      t.app.request(`/v1/workspaces/${WORKSPACE}/sources/wazzup-label${path}`, {
        method,
        headers: { authorization: auth, 'content-type': 'application/json' },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      })
    return { t, api, call, ...body }
  }

  it('syncs the team with roles right after consent (WL-08, 31, 32)', async () => {
    const { api, usersSynced } = await connected()
    expect(usersSynced).toBe(true)
    expect(api.syncUsers).toHaveBeenCalledWith(WORKSPACE, expect.any(String), [
      { id: USER, name: 'Мария' },
      { id: INTRUDER, name: 'Пётр' },
    ])
    expect(api.setUserRoles).toHaveBeenCalledWith(WORKSPACE, expect.any(String), [
      { userId: USER, role: 'manager' },
      { userId: INTRUDER, role: 'seller' },
    ])
  })

  it('lets only the owner manage channels; deletion needs an explicit delete_chats choice', async () => {
    const { t, api, call } = await connected()
    expect(((await (await call('GET', '/channels')).json()) as any).channels[0].status).toBe(
      'wait_for_password',
    )
    t.actor.role = 'member'
    expect((await call('GET', '/channels')).status).toBe(403)
    expect((await call('DELETE', `/channels/${CHANNEL}?deleteChats=true`)).status).toBe(403)
    t.actor.role = 'owner'
    expect((await call('POST', '/channels', { transport: 'whatsapp' })).status).toBe(201)
    expect((await call('POST', `/channels/${CHANNEL}/reinit`)).status).toBe(200)
    expect((await call('DELETE', `/channels/${CHANNEL}`)).status).toBe(400)
    expect(api.deleteChannel).not.toHaveBeenCalled()
    expect((await call('DELETE', `/channels/${CHANNEL}?deleteChats=false`)).status).toBe(200)
    expect(api.deleteChannel).toHaveBeenCalledWith(WORKSPACE, expect.any(String), CHANNEL, false)
    expect((await call('GET', '/channels/not-a-channel')).status).toBe(400)
  })

  it('falls back to the Wazzup channels window when the channels API is closed to Label (06/07)', async () => {
    const { t, api, call, connectionId } = await connected()
    const { WazzupLabelMessagingError } = await import('./wazzup-label-messaging')
    for (const reason of ['forbidden', 'not_found'] as const) {
      api.listChannels.mockRejectedValueOnce(new WazzupLabelMessagingError(reason))
      const closed = await call('GET', '/channels')
      expect([closed.status, await closed.json()]).toEqual([
        200,
        { channelsApi: 'CHANNELS_API_UNAVAILABLE', channels: null },
      ])
    }
    const recorded = [...t.docs.values()].find(
      (doc) => doc.collection === 'wazzup-label.channels-api.v1',
    )
    expect([recorded?.id, recorded?.doc.state]).toEqual([connectionId, 'CHANNELS_API_UNAVAILABLE'])
    const frame = await call('POST', '/channels-link')
    expect(await frame.json()).toEqual({
      url: 'https://app.wazzup24.com/iframe/channels?token=frame',
      allow: 'microphone *; clipboard-write *',
    })
    t.actor.role = 'member'
    expect((await call('POST', '/channels-link')).status).toBe(403)
    t.actor.role = 'owner'
    // Another failure is still an error, not a silent fallback.
    api.listChannels.mockRejectedValueOnce(new WazzupLabelMessagingError('provider'))
    expect((await call('GET', '/channels')).status).toBe(502)
    // Once the API answers again the screen goes back to the API.
    const open = (await (await call('GET', '/channels')).json()) as any
    expect(open.channelsApi).toBe('AVAILABLE')
    expect(
      [...t.docs.values()].find((doc) => doc.collection === 'wazzup-label.channels-api.v1')?.doc
        .state,
    ).toBe('AVAILABLE')
  })

  it('passes a 2FA password through once and returns a pairing code, echoing neither input', async () => {
    const { api, call } = await connected()
    const twoFa = await call('POST', `/channels/${CHANNEL}/2fa`, { password: 'cloud-password' })
    expect(twoFa.status).toBe(200)
    expect(await twoFa.text()).not.toContain('cloud-password')
    expect(api.channelPassword).toHaveBeenCalledWith(
      WORKSPACE,
      expect.any(String),
      CHANNEL,
      'cloud-password',
    )
    const pairing = await call('POST', `/channels/${CHANNEL}/pairing-code`, {
      phone: '+7 999 000-11-22',
    })
    expect(await pairing.json()).toEqual({ code: 'K7QX-M2PD' })
    expect(api.pairingCode).toHaveBeenCalledWith(
      WORKSPACE,
      expect.any(String),
      CHANNEL,
      '79990001122',
    )
  })

  it('shows the QR that arrived by webhook while it is fresh', async () => {
    const { t, call, connectionId } = await connected()
    const secret = t.vault.get(connectionId).credentials.webhookSecret
    const qr = 'data:image/png;base64,' + 'iVBORw0KGgo'.repeat(4)
    const hook = await t.app.request(`/v1/webhooks/wazzup-label/${WORKSPACE}/${connectionId}`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      body: JSON.stringify({
        event: 'channel.qr_update',
        data: [{ channel_id: CHANNEL, qr }],
        meta: {
          idempotency_key: 'd64d1d62-f058-4ae9-8415-218ccf3f78a1',
          timestamp: Math.floor(NOW.getTime() / 1000),
        },
      }),
    })
    expect(hook.status).toBe(200)
    await t.processPending(WORKSPACE, connectionId)
    const read = (await (await call('GET', `/channels/${CHANNEL}`)).json()) as any
    expect(read.channel.status).toBe('qr_idle')
    expect(read.qr.qr).toBe(qr)
  })

  it('gives any member their own chats window with the iframe permissions and counter', async () => {
    const { t, api, call } = await connected()
    t.actor.role = 'member'
    const global = await call('POST', '/chats-link', { scope: 'global' })
    expect(await global.json()).toEqual({
      url: 'https://app.wazzup24.com/iframe/chats?token=frame',
      allow: 'microphone *; clipboard-write *',
    })
    expect(api.chatsLink).toHaveBeenLastCalledWith(WORKSPACE, expect.any(String), {
      user: { id: USER, name: 'Мария' },
      scope: 'global',
    })
    expect((await call('POST', '/chats-link', { scope: 'card' })).status).toBe(400)
    expect(
      (await call('POST', '/chats-link', { scope: 'card', conversationId: 'wlconv_other' })).status,
    ).toBe(404)
    const card = await call('POST', '/chats-link', {
      scope: 'card',
      conversationId: 'wlconv_known',
    })
    expect(card.status).toBe(200)
    expect(await card.text()).not.toContain('79990001122')
    expect(await (await call('GET', '/available')).json()).toEqual({ available: true })
    expect(api.chatsLink).toHaveBeenLastCalledWith(WORKSPACE, expect.any(String), {
      user: { id: USER, name: 'Мария' },
      scope: 'card',
      chat: { chatType: 'whatsapp', chatId: '79990001122' },
    })
    expect(await (await call('GET', '/unanswered')).json()).toEqual({ count: 2, kind: 'red' })
  })

  it('acknowledges a burst of parallel webhooks with 200 and loses none (40, 42)', async () => {
    const { t, connectionId } = await connected()
    const secret = t.vault.get(connectionId).credentials.webhookSecret
    const hook = (index: number) =>
      t.app.request(`/v1/webhooks/wazzup-label/${WORKSPACE}/${connectionId}`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
        body: JSON.stringify({
          event: 'message.status_update',
          data: [
            {
              message_id: `a14325c0-97c0-43dd-917e-${String(index).padStart(12, '0')}`,
              request_id: null,
              status: 'delivered',
              reason: null,
            },
          ],
          meta: {
            idempotency_key: `b14325c0-97c0-43dd-917e-${String(index).padStart(12, '0')}`,
            timestamp: Math.floor(NOW.getTime() / 1000),
          },
        }),
      })
    const first = await Promise.all(Array.from({ length: 40 }, (_, index) => hook(index)))
    // The provider retries half of them: still one event each.
    const retried = await Promise.all(Array.from({ length: 20 }, (_, index) => hook(index)))
    expect([...first, ...retried].every((response) => response.status === 200)).toBe(true)
    const queued = [...t.docs.values()].filter((doc) => doc.collection.includes('webhook'))
    expect(queued).toHaveLength(40)
    await t.processPending(WORKSPACE, connectionId)
    const deliveries = [...t.docs.values()].filter((doc) => doc.collection.includes('delivery'))
    expect(deliveries).toHaveLength(40)
  })

  it('serves a file sent to a chat only by its signed, unexpired link (16)', async () => {
    const { t } = await connected()
    const { WazzupLabelOutboundFiles } = await import('./wazzup-label-messaging')
    const key = Buffer.alloc(32, 11).toString('base64')
    const file = {
      fileName: 'счёт.pdf',
      contentType: 'application/pdf',
      contentBase64: 'JVBERi0xLjQ=',
    }
    const url = await new WazzupLabelOutboundFiles(key, () => NOW).put(t.repo as never, file)
    const token = url.split('/files/')[1]!
    const fetched = await t.app.request(`/v1/public/wazzup-label/files/${token}`)
    expect(fetched.status).toBe(200)
    expect(fetched.headers.get('content-type')).toBe('application/pdf')
    expect(Buffer.from(await fetched.arrayBuffer()).toString('base64')).toBe(file.contentBase64)
    expect((await t.app.request(`/v1/public/wazzup-label/files/${token}x`)).status).toBe(404)
    const old = await new WazzupLabelOutboundFiles(
      key,
      () => new Date(NOW.getTime() - 25 * 60 * 60_000),
    ).put(t.repo as never, file)
    expect(
      (await t.app.request(`/v1/public/wazzup-label/files/${old.split('/files/')[1]}`)).status,
    ).toBe(404)
  })

  it('turns provider refusals into fixed errors without creating anything (39)', async () => {
    const { api, call } = await connected()
    const { WazzupLabelMessagingError } = await import('./wazzup-label-messaging')
    const cases = [
      ['validation', 422, 'WAZZUP_LABEL_VALIDATION_FAILED'],
      ['forbidden', 403, 'WAZZUP_LABEL_FORBIDDEN'],
      ['not_found', 404, 'WAZZUP_LABEL_NOT_FOUND'],
      ['unavailable', 409, 'WAZZUP_LABEL_REAUTHORIZE_REQUIRED'],
      ['provider', 502, 'WAZZUP_LABEL_UPSTREAM_FAILED'],
    ] as const
    for (const [reason, status, code] of cases) {
      api.createChannel.mockRejectedValueOnce(new WazzupLabelMessagingError(reason))
      const response = await call('POST', '/channels', { transport: 'whatsapp' })
      expect([response.status, ((await response.json()) as any).error.code]).toEqual([status, code])
    }
  })
})
