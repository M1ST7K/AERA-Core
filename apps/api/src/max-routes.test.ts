import { MemoryMaxStore } from '@aera/db'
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
  registerMaxRoutes(ctx.app, { auth: ctx.auth, tenants: ctx.runtime.store, store, config, now })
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
