import { MemoryMaxStore } from '@aera/db'
import {
  acceptedDelivery,
  retryableDelivery,
  unknownDelivery,
  type DeliveryResult,
} from '@aera/domain'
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

async function setup(sendText?: (chatId: string, text: string) => Promise<DeliveryResult>) {
  const now = () => new Date('2026-10-27T18:00:00.000Z')
  const ctx = await bootstrapDemoApi({ now })
  const store = new MemoryMaxStore()
  registerMaxRoutes(ctx.app, { auth: ctx.auth, tenants: ctx.runtime.store, store, config, now, ...(sendText ? { sendText } : {}) })
  const token = (await ctx.auth.issueSession(DEMO_USER_ID, 'test')).accessToken
  return { ...ctx, store, token }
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

  it('replies to private, linked chats, deduplicates webhook retries and rejects group/bot messages', async () => {
    const sent: Array<{ chatId: string; text: string }> = []
    const ctx = await setup(async (chatId, text) => {
      sent.push({ chatId, text })
      return acceptedDelivery('response-1')
    })
    const link = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/max/link`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.token}` },
    })
    const payload = new URL(((await link.json()) as { deepLink: string }).deepLink).searchParams.get('start')
    const makeWebhook = (body: object, secret = config.webhookSecret) =>
      ctx.app.request('/v1/max/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-max-bot-api-secret': secret },
        body: JSON.stringify(body),
      })
    expect((await makeWebhook({
      update_type: 'bot_started', chat_id: 7001, user: { user_id: 9001 }, payload,
    })).status).toBe(200)
    const event = {
      update_type: 'message_created',
      user_locale: 'ru',
      message: {
        sender: { user_id: 9001, is_bot: false },
        recipient: { chat_id: 7001, chat_type: 'dialog' },
        body: { mid: 'incoming-1', text: '/status' },
      },
    }
    expect((await makeWebhook(event, 'wrong')).status).toBe(401)
    expect(sent).toHaveLength(0)
    expect((await makeWebhook(event)).status).toBe(200)
    expect(sent).toEqual([{ chatId: '7001', text: 'MAX привязан к вашему аккаунту AERA.' }])
    expect((await makeWebhook(event)).status).toBe(200)
    expect(sent).toHaveLength(1)
    expect((await makeWebhook({ ...event, message: {
      ...event.message, recipient: { chat_id: 7001, chat_type: 'chat' },
      body: { mid: 'incoming-2', text: '/status' },
    } })).status).toBe(200)
    expect((await makeWebhook({ ...event, message: {
      ...event.message, sender: { user_id: 9001, is_bot: true },
      body: { mid: 'incoming-3', text: '/status' },
    } })).status).toBe(200)
    expect(sent).toHaveLength(1)
  })

  it('does not expose workspace facts after the MAX binding is revoked', async () => {
    const sent: string[] = []
    const ctx = await setup(async (_chatId, text) => {
      sent.push(text)
      return acceptedDelivery('response-2')
    })
    const link = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/max/link`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.token}` },
    })
    const payload = new URL(((await link.json()) as { deepLink: string }).deepLink).searchParams.get('start')
    const makeWebhook = (event: object) => ctx.app.request('/v1/max/webhook', {
      method: 'POST',
      headers: { 'x-max-bot-api-secret': config.webhookSecret, 'content-type': 'application/json' },
      body: JSON.stringify(event),
    })
    await makeWebhook({ update_type: 'bot_started', chat_id: 7001, user: { user_id: 9001 }, payload })
    const unlink = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/max`, {
      method: 'DELETE', headers: { authorization: `Bearer ${ctx.token}` },
    })
    expect(unlink.status).toBe(204)
    expect((await makeWebhook({
      update_type: 'message_created', user_locale: 'ru',
      message: { sender: { user_id: 9001 }, recipient: { chat_type: 'dialog', chat_id: 7001 },
        body: { mid: 'after-revoke-1', text: 'выручка за неделю' } },
    })).status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatch(/привяжите MAX/)
  })

  it('retries rate-limited replies but never duplicates an ambiguous send', async () => {
    const outcomes = [
      retryableDelivery('RATE_LIMITED'),
      acceptedDelivery('accepted-mid'),
      unknownDelivery('NETWORK_OUTCOME_UNKNOWN'),
    ]
    let calls = 0
    const ctx = await setup(async () => outcomes[calls++] ?? acceptedDelivery('extra'))
    const link = await ctx.app.request('/v1/workspaces/' + DEMO_WORKSPACE_ID + '/max/link', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ctx.token },
    })
    const payload = new URL(((await link.json()) as { deepLink: string }).deepLink).searchParams.get(
      'start',
    )
    const webhook = (body: object) =>
      ctx.app.request('/v1/max/webhook', {
        method: 'POST',
        headers: { 'x-max-bot-api-secret': config.webhookSecret, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    await webhook({
      update_type: 'bot_started',
      chat_id: 7001,
      user: { user_id: 9001 },
      payload,
    })
    const makeMessage = (mid: string) => ({
      update_type: 'message_created',
      message: {
        sender: { user_id: 9001 },
        recipient: { chat_id: 7001, chat_type: 'dialog' },
        body: { mid, text: '/status' },
      },
    })
    const first = makeMessage('retry-1')
    expect((await webhook(first)).status).toBe(503)
    expect((await webhook(first)).status).toBe(200)
    expect((await webhook(first)).status).toBe(200)
    const unknown = makeMessage('unknown-1')
    expect((await webhook(unknown)).status).toBe(200)
    expect((await webhook(unknown)).status).toBe(200)
    expect(calls).toBe(3)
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


describe('MAX data warning preferences', () => {
  it('lets only a linked private recipient change a validated interval', async () => {
    const sent: string[] = []
    const ctx = await setup(async (_chatId, message) => {
      sent.push(message)
      return acceptedDelivery('reply')
    })
    await ctx.store.linkAccount({
      maxUserId: '9001',
      workspaceId: DEMO_WORKSPACE_ID,
      userId: DEMO_USER_ID,
      chatId: '7001',
      username: null,
      firstName: 'Owner',
      lastName: null,
      language: 'ru',
      notificationsEnabled: true,
      digestEnabled: true,
      criticalAlertsEnabled: true,
      dataAlertIntervalMinutes: 10,
      lastDataAlertAt: null,
      lastAlertFingerprint: null,
      lastDigestDate: null,
      linkedAt: '2026-10-27T18:00:00.000Z',
      lastSeenAt: '2026-10-27T18:00:00.000Z',
      stoppedAt: null,
    })
    const command = (id: string, text: string, secret = config.webhookSecret) =>
      ctx.app.request('/v1/max/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-max-bot-api-secret': secret },
        body: JSON.stringify({
          update_type: 'message_created',
          user_locale: 'ru',
          message: {
            sender: { user_id: 9001, is_bot: false },
            recipient: { chat_id: 7001, chat_type: 'dialog' },
            body: { mid: id, text },
          },
        }),
      })
    expect((await command('one', '/alerts')).status).toBe(200)
    expect(sent.at(-1)).toContain('10 мин')
    expect((await command('two', '/alerts 60', 'wrong')).status).toBe(401)
    expect((await ctx.store.getAccount('9001'))?.dataAlertIntervalMinutes).toBe(10)
    expect((await command('three', '/alerts 37')).status).toBe(200)
    expect((await ctx.store.getAccount('9001'))?.dataAlertIntervalMinutes).toBe(10)
    expect((await command('four', '/alerts 60')).status).toBe(200)
    expect((await ctx.store.getAccount('9001'))?.dataAlertIntervalMinutes).toBe(60)
    expect(sent.at(-1)).toContain('1 ч')
    expect((await command('four', '/alerts 1440')).status).toBe(200)
    expect((await ctx.store.getAccount('9001'))?.dataAlertIntervalMinutes).toBe(60)
  })
})
