import { createHmac } from 'node:crypto'
import { MemoryTelegramStore, type TelegramAccount } from '@aera/db'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { HttpError } from './http'
import type { TelegramRuntimeConfig } from './telegram'
import { registerTelegramProductAccessGuards } from './telegram-product-access'

const NOW = new Date('2026-10-13T08:00:00.000Z')
const TELEGRAM_USER_ID = '42'
const CONFIG: TelegramRuntimeConfig = {
  botToken: '123456:stage3b4-test-token',
  publicBaseUrl: 'https://aera.example',
  webhookSecret: 'stage3b4-webhook-secret',
  adminUserIds: [],
}

function account(patch: Partial<TelegramAccount> = {}): TelegramAccount {
  return {
    telegramUserId: TELEGRAM_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
    userId: DEMO_USER_ID,
    username: 'stage3b4',
    firstName: 'Stage',
    lastName: 'Three',
    isPlatformAdmin: false,
    linkedAt: NOW.toISOString(),
    lastSeenAt: NOW.toISOString(),
    notificationsEnabled: true,
    digestEnabled: true,
    criticalAlertsEnabled: true,
    language: 'ru',
    ...patch,
  }
}

function initData(userId = Number(TELEGRAM_USER_ID)): string {
  const params = new URLSearchParams()
  params.set('auth_date', String(Math.floor(NOW.getTime() / 1000)))
  params.set('query_id', 'stage3b4-query')
  params.set(
    'user',
    JSON.stringify({
      id: userId,
      first_name: 'Stage',
      last_name: 'Three',
      username: 'stage3b4',
      language_code: 'ru',
    }),
  )
  const check = [...params.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(CONFIG.botToken).digest()
  const hash = createHmac('sha256', secret).update(check).digest('hex')
  params.set('hash', hash)
  return params.toString()
}

type HarnessOptions = {
  account?: TelegramAccount
  requireProductRead?: (workspaceId: string) => Promise<void>
  requireIntegrationWrite?: (workspaceId: string) => Promise<void>
}

async function harness(options: HarnessOptions = {}) {
  const api = await bootstrapDemoApi({ now: () => NOW })
  const telegramStore = new MemoryTelegramStore()
  await telegramStore.upsertAccount(options.account ?? account())

  const productRead = vi.fn(
    options.requireProductRead ?? (async (_workspaceId: string) => undefined),
  )
  const integrationWrite = vi.fn(
    options.requireIntegrationWrite ?? (async (_workspaceId: string) => undefined),
  )

  registerTelegramProductAccessGuards(api.app, {
    auth: api.auth,
    tenantStore: api.runtime.store,
    telegramStore,
    config: CONFIG,
    now: () => NOW,
    requireProductRead: productRead,
    requireIntegrationWrite: integrationWrite,
  })

  let stateCalls = 0
  let syncCalls = 0
  let webhookCalls = 0
  api.app.get('/telegram/api/state', (c) => {
    stateCalls += 1
    return c.json({ legacy: true })
  })
  api.app.post('/telegram/api/sync/:connectionId', (c) => {
    syncCalls += 1
    return c.json({ legacy: true, connectionId: c.req.param('connectionId') })
  })
  api.app.post('/telegram/webhook', (c) => {
    webhookCalls += 1
    return c.json({ legacy: true })
  })

  return {
    api,
    telegramStore,
    productRead,
    integrationWrite,
    calls: {
      state: () => stateCalls,
      sync: () => syncCalls,
      webhook: () => webhookCalls,
    },
  }
}

const initHeaders = () => ({ 'x-telegram-init-data': initData() })

function webhookUpdate(text: string) {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      chat: { id: Number(TELEGRAM_USER_ID), type: 'private' },
      from: {
        id: Number(TELEGRAM_USER_ID),
        first_name: 'Stage',
        language_code: 'ru',
      },
      text,
    },
  }
}

function callbackUpdate(data = 'summary') {
  return {
    update_id: 2,
    callback_query: {
      id: 'stage3b4-callback',
      data,
      from: {
        id: Number(TELEGRAM_USER_ID),
        first_name: 'Stage',
        language_code: 'ru',
      },
      message: {
        message_id: 2,
        chat: { id: Number(TELEGRAM_USER_ID), type: 'private' },
      },
    },
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('Telegram interactive product-access guard', () => {
  it('redacts protected dashboard data but keeps the recovery shell when product read is blocked', async () => {
    const h = await harness({
      requireProductRead: async () => {
        throw new HttpError(403, 'PRODUCT_ACCESS_BLOCKED', 'errors.productAccessBlocked')
      },
    })

    const response = await h.api.app.request('/v1/telegram/api/state', {
      headers: initHeaders(),
    })
    const body = (await response.json()) as {
      linked: boolean
      productDataAvailable?: boolean
      workspaces: Array<{ id: string }>
      preferences: { language: string }
      dashboard: { kpis: unknown[]; insights: unknown[]; connections: unknown[] }
    }

    expect(response.status).toBe(200)
    expect(body.linked).toBe(true)
    expect(body.productDataAvailable).toBe(false)
    expect(body.workspaces.some((workspace) => workspace.id === DEMO_WORKSPACE_ID)).toBe(true)
    expect(body.preferences.language).toBe('ru')
    expect(body.dashboard.kpis).toEqual([])
    expect(body.dashboard.insights).toEqual([])
    expect(body.dashboard.connections).toEqual([])
    expect(h.productRead).toHaveBeenCalledWith(DEMO_WORKSPACE_ID)
    expect(h.calls.state()).toBe(0)
  })

  it('falls through to the full state handler when product read is allowed', async () => {
    const h = await harness()

    const response = await h.api.app.request('/v1/telegram/api/state', {
      headers: initHeaders(),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ legacy: true })
    expect(h.productRead).toHaveBeenCalledWith(DEMO_WORKSPACE_ID)
    expect(h.calls.state()).toBe(1)
  })

  it('never reads commercial authority for a stale Telegram account without tenant membership', async () => {
    const h = await harness({ account: account({ userId: 'user_without_membership' }) })

    const response = await h.api.app.request('/v1/telegram/api/state', {
      headers: initHeaders(),
    })

    expect(response.status).toBe(200)
    expect(h.productRead).not.toHaveBeenCalled()
    expect(h.calls.state()).toBe(1)
  })

  it('blocks Telegram manual sync before the legacy enqueue handler', async () => {
    const h = await harness({
      requireIntegrationWrite: async () => {
        throw new HttpError(403, 'PRODUCT_ACCESS_BLOCKED', 'errors.productAccessBlocked')
      },
    })

    const response = await h.api.app.request('/v1/telegram/api/sync/conn_demo_crm', {
      method: 'POST',
      headers: initHeaders(),
    })
    const body = (await response.json()) as { error: string }

    expect(response.status).toBe(403)
    expect(body.error).toBe('PRODUCT_ACCESS_BLOCKED')
    expect(h.integrationWrite).toHaveBeenCalledWith(DEMO_WORKSPACE_ID)
    expect(h.calls.sync()).toBe(0)
  })

  it('allows onboarding-aware Telegram manual sync to reach the legacy handler', async () => {
    const h = await harness()

    const response = await h.api.app.request('/v1/telegram/api/sync/conn_demo_crm', {
      method: 'POST',
      headers: initHeaders(),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ legacy: true, connectionId: 'conn_demo_crm' })
    expect(h.integrationWrite).toHaveBeenCalledWith(DEMO_WORKSPACE_ID)
    expect(h.calls.sync()).toBe(1)
  })

  it('intercepts a blocked protected bot question after Telegram and tenant authority', async () => {
    const sent: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }),
    )
    const h = await harness({
      requireProductRead: async () => {
        throw new HttpError(403, 'PRODUCT_ACCESS_BLOCKED', 'errors.productAccessBlocked')
      },
    })

    const response = await h.api.app.request('/v1/telegram/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': CONFIG.webhookSecret,
      },
      body: JSON.stringify(webhookUpdate('Сколько выручки?')),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(h.productRead).toHaveBeenCalledWith(DEMO_WORKSPACE_ID)
    expect(h.calls.webhook()).toBe(0)
    expect(sent.some((payload) => payload['chat_id'] === Number(TELEGRAM_USER_ID))).toBe(true)
  })

  it('leaves callback acknowledgement to the legacy handler when product read is allowed', async () => {
    const telegramCalls = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )
    vi.stubGlobal('fetch', telegramCalls)
    const h = await harness()

    const response = await h.api.app.request('/v1/telegram/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': CONFIG.webhookSecret,
      },
      body: JSON.stringify(callbackUpdate()),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ legacy: true })
    expect(h.productRead).toHaveBeenCalledWith(DEMO_WORKSPACE_ID)
    expect(h.calls.webhook()).toBe(1)
    expect(telegramCalls).not.toHaveBeenCalled()
  })

  it('acknowledges a protected callback only when the guard blocks legacy handling', async () => {
    const payloads: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }),
    )
    const h = await harness({
      requireProductRead: async () => {
        throw new HttpError(403, 'PRODUCT_ACCESS_BLOCKED', 'errors.productAccessBlocked')
      },
    })

    const response = await h.api.app.request('/v1/telegram/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': CONFIG.webhookSecret,
      },
      body: JSON.stringify(callbackUpdate()),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(h.calls.webhook()).toBe(0)
    expect(payloads.filter((payload) => payload['callback_query_id'] === 'stage3b4-callback')).toHaveLength(1)
    expect(payloads.filter((payload) => payload['chat_id'] === Number(TELEGRAM_USER_ID))).toHaveLength(1)
  })

  it('leaves recovery bot commands outside commercial product access', async () => {
    const h = await harness({
      requireProductRead: async () => {
        throw new Error('should not run')
      },
    })

    const response = await h.api.app.request('/v1/telegram/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': CONFIG.webhookSecret,
      },
      body: JSON.stringify(webhookUpdate('/support')),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ legacy: true })
    expect(h.productRead).not.toHaveBeenCalled()
    expect(h.calls.webhook()).toBe(1)
  })
})
