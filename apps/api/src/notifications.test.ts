import type { AuthSessionDto } from '@aera/contracts'
import {
  createPgliteDb,
  DrizzleNotificationStore,
  MemoryNotificationStore,
  webPushKeys,
  type PgliteDb,
} from '@aera/db'
import type { BillingReader, OnboardingReader } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi, bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'
import { NotificationCenter, plainText, runNotificationSweep } from './notifications'
import { generateVapidKeys, type PushResult } from './web-push'

const KEY = Buffer.alloc(32, 5).toString('base64')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  corsOrigins: [],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}
const NOW = new Date('2026-10-17T06:30:00.000Z')
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
let token: string
let userId: string

const request = async (
  path: string,
  init: { method?: string; body?: unknown; auth?: boolean } = {},
) => {
  const response = await api.app.request(`/v1${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.auth === false ? {} : { authorization: `Bearer ${token}` }),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    database: pg,
    scrypt: { N: 2 ** 10, r: 8, p: 1 },
    now: () => NOW,
  })
  await api.app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'notify@example.com',
      password: 'long enough password',
      displayName: 'N',
    }),
  })
  const login = await api.app.request('/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'notify@example.com', password: 'long enough password' }),
  })
  const session = (await login.json()) as AuthSessionDto
  token = session.accessToken
  userId = session.user.id
  await api.runtime.store.createOwnedWorkspace(
    {
      id: 'ws_notify',
      name: 'Notify',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    } as never,
    userId,
  )
})

afterAll(async () => {
  await api.close()
})

describe('cabinet notifications and web push', () => {
  it('keeps one notification per event, respects settings and pushes to subscribed browsers', async () => {
    const pushed: { endpoint: string; payload: unknown }[] = []
    let answer: PushResult = 'sent'
    const center = new NotificationCenter(
      new DrizzleNotificationStore(pg.db as never),
      KEY,
      () => NOW,
      async (subscription, payload) => {
        pushed.push({ endpoint: subscription.endpoint, payload })
        return answer
      },
    )

    expect((await request('/me/notifications')).body).toEqual({ unread: 0, items: [] })
    expect((await request('/me/notification-settings')).body).toEqual({
      digest: true,
      signals: true,
      dataProblems: true,
      trial: true,
    })
    expect((await request('/me/notifications', { auth: false })).status).toBe(401)

    const p256dh = generateVapidKeys().publicKey
    const auth = Buffer.alloc(16, 3).toString('base64url')
    expect(
      (
        await request('/me/push-subscriptions', {
          method: 'POST',
          body: { endpoint: 'https://evil.example/x', keys: { p256dh, auth } },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request('/me/push-subscriptions', {
          method: 'POST',
          body: { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh, auth } },
        })
      ).status,
    ).toBe(201)

    const event = {
      userId,
      workspaceId: 'ws_notify',
      kind: 'data_problem' as const,
      title: 'Проблема с данными',
      body: 'Подключений требуют внимания: 1.',
      dedupKey: 'data:abc',
    }
    expect(await center.notify(event)).toBe(true)
    expect(await center.notify(event)).toBe(false)
    expect(pushed).toHaveLength(1)
    expect(pushed[0]).toMatchObject({
      endpoint: 'https://web.push.apple.com/abc',
      payload: { title: 'Проблема с данными', url: '/account/notifications' },
    })

    const feed = await request('/me/notifications')
    expect(feed.body.unread).toBe(1)
    expect(feed.body.items[0]).toMatchObject({
      kind: 'data_problem',
      title: 'Проблема с данными',
      readAt: null,
    })
    expect(feed.body.items[0]).not.toHaveProperty('dedupKey')
    expect((await request('/me/notifications/read', { method: 'POST', body: {} })).status).toBe(200)
    expect((await request('/me/notifications')).body.unread).toBe(0)

    expect(
      (
        await request('/me/notification-settings', {
          method: 'PATCH',
          body: { dataProblems: false },
        })
      ).body.dataProblems,
    ).toBe(false)
    expect(await center.notify({ ...event, dedupKey: 'data:def' })).toBe(false)
    expect(
      (
        await request('/me/notification-settings', {
          method: 'PATCH',
          body: { dataProblems: 'no' },
        })
      ).status,
    ).toBe(400)
    await request('/me/notification-settings', { method: 'PATCH', body: { dataProblems: true } })

    // A browser that dropped the subscription is forgotten after the next push.
    answer = 'gone'
    expect(await center.notify({ ...event, dedupKey: 'data:ghi' })).toBe(true)
    expect(await center.store.listSubscriptions(userId)).toEqual([])
  })

  it('serves one stable VAPID key and keeps the private half encrypted', async () => {
    const first = (await request('/me/push')).body.publicKey as string
    const second = (await request('/me/push')).body.publicKey as string
    expect(first).toMatch(/^B[A-Za-z0-9_-]{86}$/)
    expect(second).toBe(first)
    const [row] = await pg.db.select().from(webPushKeys)
    expect(row?.publicKey).toBe(first)
    expect(row?.privateCiphertext).not.toContain('MIG')
  })

  it('turns digest HTML into readable plain text', () => {
    expect(plainText('<b>Сводка · A &amp; B</b>\n\n\n<i>7 дней</i>')).toBe(
      'Сводка · A & B\n\n7 дней',
    )
  })

  it('warns every member two days before the trial ends, once', async () => {
    const demo = await bootstrapDemoApi({ now: () => NOW })
    const pushed: unknown[] = []
    const center = new NotificationCenter(
      new MemoryNotificationStore(),
      undefined,
      () => NOW,
      async (_s, payload) => {
        pushed.push(payload)
        return 'sent'
      },
    )
    const billing = { getSubscriptionAccess: async () => undefined } as unknown as BillingReader
    const onboarding = {
      getWorkspaceOnboarding: async () => ({ stage: 'activated' }),
      getTrialGrantForWorkspace: async (workspaceId: string) => ({
        id: 'trial_1',
        workspaceId,
        granteeUserId: DEMO_USER_ID,
        trigger: 'FIRST_INTEGRATION_SYNC_SUCCEEDED',
        sourceConnectionId: 'c',
        sourceSyncJobId: 'j',
        grantedAt: new Date(NOW.getTime() - 6 * 86_400_000).toISOString(),
        expiresAt: new Date(NOW.getTime() + 30 * 3_600_000).toISOString(),
      }),
      getTrialGrantForGrantee: async () => undefined,
    } as unknown as OnboardingReader
    const options = { tenantStore: demo.runtime.store, center, billing, onboarding }
    await runNotificationSweep(options, NOW)
    await runNotificationSweep(options, NOW)
    const feed = await center.store.listNotifications(DEMO_USER_ID, 10)
    const trial = feed.items.filter((item) => item.kind === 'trial')
    expect(trial).toHaveLength(1)
    expect(trial[0]).toMatchObject({
      workspaceId: DEMO_WORKSPACE_ID,
      title: 'Пробный период закончится через 2 дня',
      link: '/account/billing',
    })
  })
})
