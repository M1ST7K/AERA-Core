import { createHmac } from 'node:crypto'
import { MemoryMaxStore } from '@aera/db'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { registerMaxRoutes } from './max'
import type { MaxRuntimeConfig } from './max-config'
import { validateMaxInitData } from './max-miniapp'

const config: MaxRuntimeConfig = {
  botToken: 'x'.repeat(32),
  botUsername: 'aera_test_bot',
  webhookSecret: 'secret-123',
  publicBaseUrl: 'https://aera.example',
}
const NOW = new Date('2026-11-05T12:00:00.000Z')
const nowSeconds = Math.floor(NOW.getTime() / 1000)

function sign(fields: Record<string, string>, token = config.botToken): string {
  const pairs = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .sort()
  const secret = createHmac('sha256', 'WebAppData').update(token).digest()
  const hash = createHmac('sha256', secret).update(pairs.join('\n')).digest('hex')
  return new URLSearchParams({ ...fields, hash }).toString()
}

function launch(overrides: Partial<Record<string, string>> = {}, token?: string) {
  const fields: Record<string, string> = {
    auth_date: String(nowSeconds - 30),
    query_id: 'q-1',
    user: JSON.stringify({ id: 9001, first_name: 'Owner', username: 'owner', language_code: 'ru' }),
    chat: JSON.stringify({ id: 7001, type: 'DIALOG' }),
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete fields[key]
    else fields[key] = value
  }
  return sign(fields, token)
}

async function setup() {
  const now = () => NOW
  const ctx = await bootstrapDemoApi({ now })
  const store = new MemoryMaxStore()
  registerMaxRoutes(ctx.app, { auth: ctx.auth, tenants: ctx.runtime.store, store, config, now })
  const token = (await ctx.auth.issueSession(DEMO_USER_ID, 'test')).accessToken
  return { ...ctx, store, token }
}

describe('validateMaxInitData', () => {
  it('accepts data signed with the bot token, also when encoded once more', () => {
    const data = launch()
    expect(validateMaxInitData(data, config.botToken, NOW).user.id).toBe(9001)
    expect(validateMaxInitData(encodeURIComponent(data), config.botToken, NOW).chat).toEqual({
      id: '7001',
      type: 'DIALOG',
    })
  })

  it('rejects a foreign token, tampering and stale launches', () => {
    expect(() => validateMaxInitData(launch({}, 'y'.repeat(32)), config.botToken, NOW)).toThrow(
      'MAX_INIT_INVALID',
    )
    const tampered = launch().replace('9001', '9002')
    expect(() => validateMaxInitData(tampered, config.botToken, NOW)).toThrow('MAX_INIT_INVALID')
    const stale = launch({ auth_date: String(nowSeconds - 7 * 60 * 60) })
    expect(() => validateMaxInitData(stale, config.botToken, NOW)).toThrow('MAX_INIT_EXPIRED')
    expect(() => validateMaxInitData('', config.botToken, NOW)).toThrow('MAX_INIT_INVALID')
  })
})

describe('MAX mini app session', () => {
  const session = (ctx: Awaited<ReturnType<typeof setup>>, data: string) =>
    ctx.app.request('/v1/max/api/session', {
      method: 'POST',
      headers: { 'x-max-init-data': data },
    })
  const link = (ctx: Awaited<ReturnType<typeof setup>>, data: string, token = ctx.token) =>
    ctx.app.request('/v1/max/api/link-session', {
      method: 'POST',
      headers: { 'x-max-init-data': data, authorization: `Bearer ${token}` },
    })

  it('does not sign in an unlinked MAX account', async () => {
    const ctx = await setup()
    expect((await session(ctx, launch())).status).toBe(404)
    expect((await session(ctx, launch({}, 'y'.repeat(32)))).status).toBe(401)
  })

  it('links from a signed-in cabinet inside the bot dialog, then signs in without a password', async () => {
    const ctx = await setup()
    const linked = await link(ctx, launch())
    expect(linked.status).toBe(200)
    expect(await linked.json()).toMatchObject({ linked: 'new' })
    expect(await ctx.store.getAccount('9001')).toMatchObject({
      userId: DEMO_USER_ID,
      workspaceId: DEMO_WORKSPACE_ID,
      chatId: '7001',
    })
    expect(await (await link(ctx, launch())).json()).toMatchObject({ linked: 'existing' })

    const signedIn = await session(ctx, launch())
    expect(signedIn.status).toBe(200)
    const body = (await signedIn.json()) as { accessToken: string; user: { id: string } }
    expect(body.user.id).toBe(DEMO_USER_ID)
    expect((await ctx.auth.resolveAccess(body.accessToken)).userId).toBe(DEMO_USER_ID)
  })

  it('needs fresh launch data to sign in and a private dialog to link', async () => {
    const ctx = await setup()
    expect(
      (await link(ctx, launch({ chat: JSON.stringify({ id: 5, type: 'CHAT' }) }))).status,
    ).toBe(409)
    expect((await link(ctx, launch({ chat: undefined }))).status).toBe(409)
    expect((await link(ctx, launch(), 'not-a-token')).status).toBe(401)
    await link(ctx, launch())
    expect(
      (await session(ctx, launch({ auth_date: String(nowSeconds - 2 * 60 * 60) }))).status,
    ).toBe(401)
  })

  it('stops signing in after the user stops the bot', async () => {
    const ctx = await setup()
    await link(ctx, launch())
    await ctx.store.stopAccount('9001', NOW.toISOString())
    expect((await session(ctx, launch())).status).toBe(404)
  })
})
