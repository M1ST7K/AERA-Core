import { createHmac } from 'node:crypto'
import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { MetaInboxAdapter, VkGroupInboxAdapter } from './inbox-providers'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const VK_TOKEN = `vk1.a.${'x'.repeat(120)}`
const PAGE_TOKEN = `EAAB${'y'.repeat(150)}`
const APP_SECRET = 'meta-app-secret-for-tests-0001'
const VERIFY = 'meta-verify-token-for-tests-01'
const now = '2026-11-13T12:00:00.000Z'

type Seen = { url: string; body: string }

/** A fake VK + Graph API that records every call. */
function fakeFetch(seen: Seen[]) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const body = typeof init?.body === 'string' ? init.body : ''
    seen.push({ url, body })
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })
    if (url.endsWith('/groups.getById'))
      return json({ response: { groups: [{ id: 777, name: 'Пекарня' }] } })
    if (url.endsWith('/groups.getCallbackConfirmationCode'))
      return json({ response: { code: 'a1b2c3' } })
    if (url.endsWith('/groups.addCallbackServer')) return json({ response: { server_id: 9 } })
    if (url.endsWith('/groups.setCallbackSettings')) return json({ response: 1 })
    if (url.endsWith('/groups.setSettings')) return json({ response: 1 })
    if (url.endsWith('/messages.send')) return json({ response: 555 })
    if (url.includes('graph.facebook.com') && url.includes('/me?'))
      return json({
        id: '1001',
        name: 'Пекарня FB',
        instagram_business_account: { id: '1784', username: 'bakery' },
      })
    if (url.includes('/me/subscribed_apps')) return json({ success: true })
    if (url.includes('/me/messages')) return json({ recipient_id: 'igsid-1', message_id: 'm_out' })
    return new Response('{}', { status: 404 })
  }
}

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let seen: Seen[]

async function call(method: string, path: string, body?: unknown) {
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
}

async function boot(meta: boolean) {
  seen = []
  const doFetch = fakeFetch(seen) as typeof fetch
  ctx = await bootstrapDemoApi({
    now: () => new Date(now),
    inbox: {
      publicBaseUrl: 'https://api.example.test',
      adapters: {
        vk_group: new VkGroupInboxAdapter(doFetch),
        instagram: new MetaInboxAdapter('instagram', doFetch),
        facebook: new MetaInboxAdapter('facebook', doFetch),
      },
      ...(meta ? { meta: { appSecret: APP_SECRET, verifyToken: VERIFY } } : {}),
    },
  })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
}

describe('VK community chats', () => {
  beforeEach(() => boot(false))

  it('connects, answers VK confirmation, ingests messages and replies', async () => {
    const created = await call('POST', '/inbox/channels', { provider: 'vk_group', token: VK_TOKEN })
    expect(created.status).toBe(201)
    expect(created.body.channel.name).toBe('Пекарня')
    expect(JSON.stringify(created.body)).not.toContain(VK_TOKEN)
    const add = seen.find((item) => item.url.endsWith('/groups.addCallbackServer'))
    const params = new URLSearchParams(add?.body ?? '')
    const hookUrl = params.get('url') ?? ''
    const secret = params.get('secret_key') ?? ''
    expect(hookUrl).toMatch(/\/v1\/inbox\/hooks\/vk_group\/inch_[^/]+\/[A-Za-z0-9_-]{30,}$/)
    expect(hookUrl.endsWith(secret)).toBe(true)
    const path = hookUrl.replace('https://api.example.test', '')

    const confirm = await ctx.app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'confirmation', group_id: 777 }),
    })
    expect(await confirm.text()).toBe('a1b2c3')

    const wrong = await ctx.app.request(path.replace(/\/[^/]+$/, '/nope'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'confirmation', group_id: 777 }),
    })
    expect(wrong.status).toBe(404)

    const event = await ctx.app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'message_new',
        group_id: 777,
        object: {
          message: {
            id: 31,
            peer_id: 4242,
            from_id: 4242,
            text: 'Есть торты?',
            date: 1_794_500_000,
          },
        },
      }),
    })
    expect(await event.text()).toBe('ok')
    const list = await call('GET', '/inbox/conversations')
    expect(list.body.conversations).toHaveLength(1)
    const chat = list.body.conversations[0]
    expect(chat).toMatchObject({
      provider: 'vk_group',
      transport: 'vk',
      lastMessagePreview: 'Есть торты?',
    })

    const reply = await call('POST', `/inbox/conversations/${chat.id}/messages`, { text: 'Да!' })
    expect(reply.status).toBe(201)
    expect(reply.body.message.status).toBe('sent')
    const send = new URLSearchParams(seen.find((item) => item.url.endsWith('/messages.send'))?.body)
    expect(send.get('peer_id')).toBe('4242')
    expect(send.get('message')).toBe('Да!')
  })

  it('parses only personal chats', () => {
    const vk = new VkGroupInboxAdapter(async () => new Response('{}'))
    const message = (peer: number) => ({
      type: 'message_new',
      object: { message: { id: 1, peer_id: peer, text: 'hi', date: 1_794_500_000 } },
    })
    expect(vk.parse(message(2_000_000_001), now)).toEqual([])
    expect(vk.parse(message(5), now)[0]).toMatchObject({ externalChatId: '5', echo: false })
    const reply = { type: 'message_reply', object: { id: 2, peer_id: 5, text: 'ответ', date: 1 } }
    expect(vk.parse(reply, now)[0]).toMatchObject({ echo: true, externalMessageId: 'vk_2' })
  })
})

describe('Instagram and Facebook chats', () => {
  it('stay off without AERA’s Meta app', async () => {
    await boot(false)
    const list = await call('GET', '/inbox/channels')
    expect(list.body.metaConnectable).toBe(false)
    const created = await call('POST', '/inbox/channels', {
      provider: 'instagram',
      token: PAGE_TOKEN,
    })
    expect(created.status).toBe(503)
    expect(created.body.error.code).toBe('INBOX_META_NOT_CONFIGURED')
  })

  it('verifies the webhook, accepts only signed events and routes them by account id', async () => {
    await boot(true)
    const created = await call('POST', '/inbox/channels', {
      provider: 'instagram',
      token: PAGE_TOKEN,
    })
    expect(created.status).toBe(201)
    expect(created.body.channel.name).toBe('@bakery')
    expect(seen.some((item) => item.url.includes('/me/subscribed_apps'))).toBe(true)

    const challenge = await ctx.app.request(
      `/v1/inbox/hooks/meta?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=777`,
    )
    expect(await challenge.text()).toBe('777')
    const badChallenge = await ctx.app.request(
      '/v1/inbox/hooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=777',
    )
    expect(badChallenge.status).toBe(403)

    const payload = JSON.stringify({
      object: 'instagram',
      entry: [
        {
          id: '1784',
          time: 1,
          messaging: [
            {
              sender: { id: 'igsid-1' },
              recipient: { id: '1784' },
              timestamp: 1_794_500_000_000,
              message: { mid: 'mid-1', text: 'Сколько стоит?' },
            },
          ],
        },
      ],
    })
    const sign = (raw: string) =>
      `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`
    const unsigned = await ctx.app.request('/v1/inbox/hooks/meta', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' },
      body: payload,
    })
    expect(unsigned.status).toBe(401)
    const signed = await ctx.app.request('/v1/inbox/hooks/meta', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(payload) },
      body: payload,
    })
    expect(signed.status).toBe(200)
    const list = await call('GET', '/inbox/conversations')
    expect(list.body.conversations).toHaveLength(1)
    const chat = list.body.conversations[0]
    expect(chat).toMatchObject({ provider: 'instagram', lastMessagePreview: 'Сколько стоит?' })
    const reply = await call('POST', `/inbox/conversations/${chat.id}/messages`, { text: '500 ₽' })
    expect(reply.body.message.status).toBe('sent')
    const out = JSON.parse(seen.find((item) => item.url.includes('/me/messages'))?.body ?? '{}')
    expect(out).toMatchObject({ recipient: { id: 'igsid-1' }, message: { text: '500 ₽' } })
  })

  it('parses echoes as outgoing and ignores the other object type', () => {
    const fb = new MetaInboxAdapter('facebook', async () => new Response('{}'))
    const event = (sender: string, recipient: string, echo = false) => ({
      object: 'page',
      entry: [
        {
          id: '1001',
          messaging: [
            {
              sender: { id: sender },
              recipient: { id: recipient },
              timestamp: 1,
              message: { mid: 'x', text: 't', ...(echo ? { is_echo: true } : {}) },
            },
          ],
        },
      ],
    })
    expect(fb.parse(event('psid', '1001'), now)[0]).toMatchObject({
      externalChatId: 'psid',
      echo: false,
    })
    expect(fb.parse(event('1001', 'psid', true), now)[0]).toMatchObject({
      externalChatId: 'psid',
      echo: true,
    })
    expect(fb.parse({ ...event('psid', '1001'), object: 'instagram' }, now)).toEqual([])
  })
})
