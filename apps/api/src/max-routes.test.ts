import { MemoryMaxStore } from '@aera/db'
import { acceptedDelivery } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { registerMaxRoutes } from './max'
import type { MaxRuntimeConfig } from './max-config'

const config: MaxRuntimeConfig = {
  botToken: 'x'.repeat(32),
  botUsername: 'aera_test_bot',
  webhookSecret: 'secret-123',
  publicBaseUrl: 'https://aera.example',
}

async function setup() {
  const now = () => new Date('2026-10-27T18:00:00.000Z')
  const ctx = await bootstrapDemoApi({ now })
  const store = new MemoryMaxStore()
  const messages: Array<{ chatId: string; text: string }> = []
  registerMaxRoutes(ctx.app, {
    auth: ctx.auth,
    tenants: ctx.runtime.store,
    store,
    config,
    now,
    sendText: async (chatId, text) => {
      messages.push({ chatId, text })
      return acceptedDelivery('test-mid')
    },
  })
  const token = (await ctx.auth.issueSession(DEMO_USER_ID, 'test')).accessToken
  return { ...ctx, store, token, messages }
}

describe('MAX verified binding', () => {
  it('issues an opaque one-time deep link and binds only after authenticated bot_started webhook', async () => {
    const ctx = await setup()
    const link = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/max/link`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.token}` },
    })
    expect(link.status).toBe(201)
    const body = (await link.json()) as { deepLink: string }
    expect(body.deepLink).not.toContain(DEMO_USER_ID)
    expect(body.deepLink).not.toContain(DEMO_WORKSPACE_ID)
    const payload = new URL(body.deepLink).searchParams.get('start')
    expect(payload).toMatch(/^aera_[A-Za-z0-9_-]+$/)

    const webhook = (secret = config.webhookSecret) =>
      ctx.app.request('/v1/max/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-max-bot-api-secret': secret },
        body: JSON.stringify({
          update_type: 'bot_started',
          chat_id: 7001,
          user: { user_id: 9001, username: 'owner' },
          payload,
          user_locale: 'ru',
        }),
      })
    expect((await webhook('wrong')).status).toBe(401)
    expect((await webhook()).status).toBe(200)
    expect((await webhook()).status).toBe(409)

    const status = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/max`, {
      headers: { authorization: `Bearer ${ctx.token}` },
    })
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ configured: true, linked: true })
    expect(await ctx.store.getAccountByUserId(DEMO_USER_ID)).toMatchObject({
      maxUserId: '9001',
      chatId: '7001',
      workspaceId: DEMO_WORKSPACE_ID,
      userId: DEMO_USER_ID,
      stoppedAt: null,
    })
  })

  it('fails closed when MAX is not configured', async () => {
    const ctx = await bootstrapDemoApi()
    const store = new MemoryMaxStore()
    registerMaxRoutes(ctx.app, { auth: ctx.auth, tenants: ctx.runtime.store, store })
    const token = (await ctx.auth.issueSession(DEMO_USER_ID, 'test')).accessToken
    const res = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/max/link`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(422)
  })
})

describe('MAX private dialog commands', () => {
  const incoming = (senderId: number, chatId: number, text: string, chatType = 'dialog') =>
    JSON.stringify({
      update_type: 'message_created',
      message: {
        sender: { user_id: senderId, is_bot: false },
        recipient: { chat_id: chatId, chat_type: chatType },
        body: { text, mid: 'user-msg-1' },
      },
    })

  it('never exposes workspace facts in group chats and channels', async () => {
    const ctx = await setup()
    const res = await ctx.app.request('/v1/max/webhook', {
      method: 'POST',
      headers: { 'x-max-bot-api-secret': config.webhookSecret, 'content-type': 'application/json' },
      body: incoming(9001, 7001, '/status', 'chat'),
    })
    expect(res.status).toBe(200)
    expect(ctx.messages).toEqual([])
  })

  it('guides an unlinked user without granting access', async () => {
    const ctx = await setup()
    const res = await ctx.app.request('/v1/max/webhook', {
      method: 'POST',
      headers: { 'x-max-bot-api-secret': config.webhookSecret, 'content-type': 'application/json' },
      body: incoming(9001, 7001, '/status'),
    })
    expect(res.status).toBe(200)
    expect(ctx.messages).toHaveLength(1)
    expect(ctx.messages[0]?.text).toContain('подключите MAX')
  })

  it('answers status and help only in a verified linked dialog', async () => {
    const ctx = await setup()
    const link = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/max/link`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.token}` },
    })
    const { deepLink } = (await link.json()) as { deepLink: string }
    const payload = new URL(deepLink).searchParams.get('start')
    const started = await ctx.app.request('/v1/max/webhook', {
      method: 'POST',
      headers: { 'x-max-bot-api-secret': config.webhookSecret, 'content-type': 'application/json' },
      body: JSON.stringify({
        update_type: 'bot_started',
        chat_id: 7001,
        user: { user_id: 9001 },
        payload,
      }),
    })
    expect(started.status).toBe(200)
    for (const text of ['/status', '/help']) {
      const res = await ctx.app.request('/v1/max/webhook', {
        method: 'POST',
        headers: {
          'x-max-bot-api-secret': config.webhookSecret,
          'content-type': 'application/json',
        },
        body: incoming(9001, 7001, text),
      })
      expect(res.status).toBe(200)
    }
    expect(ctx.messages).toHaveLength(2)
    expect(ctx.messages[0]?.text).toContain('AERA подключена')
    expect(ctx.messages[1]?.text).toContain('метриках')
    expect(JSON.stringify(ctx.messages)).not.toContain(DEMO_USER_ID)
    expect(JSON.stringify(ctx.messages)).not.toContain(DEMO_WORKSPACE_ID)
  })
})
