import {
  createPgliteDb,
  DrizzleBillingReader,
  DrizzleOnboardingReader,
  MemoryNotificationStore,
  type PgliteDb,
} from '@aera/db'
import type { ApiErrorDto, AuthSessionDto, WorkspaceSummaryDto } from '@aera/contracts'
import type { WorkspaceEntitlementsDto } from '@aera/contracts/entitlements'
import type { WorkspaceSubscriptionDto } from '@aera/contracts/subscription'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'
import { NotificationCenter, runNotificationSweep } from './notifications'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const KEY = Buffer.alloc(32, 9).toString('base64')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  corsOrigins: ['tauri://localhost'],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}

let clock = new Date('2026-11-03T12:00:00.000Z')
const now = () => clock
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>

type App = typeof api.app

const call = async <T>(
  app: App,
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {},
) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-aera-client': 'desktop/test',
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T }
}

const register = (email: string) =>
  call<AuthSessionDto>(api.app, 'POST', '/auth/register', {
    body: { email, password: 'long enough password', displayName: email.split('@')[0] },
  })

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, { now, scrypt: FAST, database: pg })
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('registration 7×24h trial', () => {
  it('starts an immutable trial on register that survives logout and is readable by the cabinet', async () => {
    const created = await register('trial-owner@example.com')
    expect(created.status).toBe(201)
    const token = created.body.accessToken
    const me = await call<{ workspaces: WorkspaceSummaryDto[] }>(api.app, 'GET', '/me', { token })
    expect(me.status).toBe(200)
    const workspaceId = me.body.workspaces[0]?.id
    expect(workspaceId).toMatch(/^ws_/)

    const entitlements = await call<WorkspaceEntitlementsDto>(
      api.app,
      'GET',
      `/workspaces/${workspaceId}/entitlements`,
      { token },
    )
    expect(entitlements.status).toBe(200)
    expect(entitlements.body.effectiveAccess).toMatchObject({
      mode: 'FULL',
      source: 'TRIAL_GRANT',
      reason: 'TRIAL_ACTIVE',
      subscriptionStatus: 'TRIALING',
      effectiveUntil: '2026-11-10T12:00:00.000Z',
    })
    expect(entitlements.body.productAccess).toBe('FREE')
    expect(entitlements.body.frozen).toBe(false)
    expect(entitlements.body.trial).toEqual({
      startedAt: '2026-11-03T12:00:00.000Z',
      endsAt: '2026-11-10T12:00:00.000Z',
      remainingMs: 604_800_000,
      resetsOnReconnect: false,
    })

    const subscription = await call<WorkspaceSubscriptionDto>(
      api.app,
      'GET',
      `/workspaces/${workspaceId}/billing/subscription`,
      { token },
    )
    expect(subscription.body.subscription).toMatchObject({
      status: 'TRIALING',
      plan: null,
      trialStart: '2026-11-03T12:00:00.000Z',
      trialEnd: '2026-11-10T12:00:00.000Z',
      basePrice: null,
    })

    await call(api.app, 'POST', '/auth/logout', {
      token,
      body: { refreshToken: created.body.refreshToken },
    })
    const login = await call<AuthSessionDto>(api.app, 'POST', '/auth/login', {
      body: { email: 'trial-owner@example.com', password: 'long enough password' },
    })
    const again = await call<WorkspaceEntitlementsDto>(
      api.app,
      'GET',
      `/workspaces/${workspaceId}/entitlements`,
      { token: login.body.accessToken },
    )
    expect(again.body.trial).toEqual(entitlements.body.trial)

    const duplicate = await register('trial-owner@example.com')
    expect(duplicate.status).toBe(400)
    expect((duplicate.body as unknown as ApiErrorDto).error.code).toBe('REGISTRATION_FAILED')
  })

  it('does not start a second clock on another workspace of the same owner', async () => {
    const created = await register('trial-second@example.com')
    const token = created.body.accessToken
    const extra = await call<WorkspaceSummaryDto>(api.app, 'POST', '/workspaces', {
      token,
      body: {
        name: 'Другая компания',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        expectedBusinessSources: 1,
      },
    })
    expect(extra.status).toBe(201)
    const entitlements = await call<WorkspaceEntitlementsDto>(
      api.app,
      'GET',
      `/workspaces/${extra.body.id}/entitlements`,
      { token },
    )
    expect(entitlements.body.trial).toMatchObject({
      startedAt: '2026-11-03T12:00:00.000Z',
      endsAt: '2026-11-10T12:00:00.000Z',
      resetsOnReconnect: false,
    })
  })

  it('paywalls after 7×24h without creating debt and emits trial notices', async () => {
    const created = await register('trial-expire@example.com')
    let token = created.body.accessToken
    let refreshToken = created.body.refreshToken
    const userId = created.body.user.id
    const me = await call<{ workspaces: WorkspaceSummaryDto[] }>(api.app, 'GET', '/me', { token })
    const workspaceId = me.body.workspaces[0]!.id
    const billing = new DrizzleBillingReader(pg.db)
    const onboarding = new DrizzleOnboardingReader(pg.db)
    const center = new NotificationCenter(new MemoryNotificationStore(), undefined, now)

    const refresh = async () => {
      const session = await call<AuthSessionDto>(api.app, 'POST', '/auth/refresh', {
        body: { refreshToken },
      })
      expect(session.status).toBe(200)
      token = session.body.accessToken
      refreshToken = session.body.refreshToken
    }

    clock = new Date('2026-11-08T12:00:00.000Z')
    await refresh()
    await runNotificationSweep(
      { tenantStore: api.runtime.store, center, billing, onboarding },
      clock,
    )
    await runNotificationSweep(
      { tenantStore: api.runtime.store, center, billing, onboarding },
      clock,
    )
    const twoDaysLeft = await center.store.listNotifications(userId, 20)
    expect(twoDaysLeft.items.filter((item) => item.dedupKey.includes('TRIAL_ENDING:48h'))).toHaveLength(1)

    clock = new Date('2026-11-09T12:00:00.000Z')
    await refresh()
    await runNotificationSweep(
      { tenantStore: api.runtime.store, center, billing, onboarding },
      clock,
    )
    const soon = await call<WorkspaceEntitlementsDto>(
      api.app,
      'GET',
      `/workspaces/${workspaceId}/entitlements`,
      { token },
    )
    expect(soon.body.trial?.remainingMs).toBe(24 * 3_600_000)
    expect(soon.body.frozen).toBe(false)
    const ending = await center.store.listNotifications(userId, 20)
    expect(ending.items.some((item) => item.dedupKey.includes('TRIAL_ENDING:24h'))).toBe(true)

    clock = new Date('2026-11-10T12:00:00.000Z')
    await refresh()
    await runNotificationSweep(
      { tenantStore: api.runtime.store, center, billing, onboarding },
      clock,
    )
    const expired = await call<WorkspaceEntitlementsDto>(
      api.app,
      'GET',
      `/workspaces/${workspaceId}/entitlements`,
      { token },
    )
    expect(expired.body).toMatchObject({
      frozen: true,
      productAccess: 'BLOCKED',
      effectiveAccess: {
        mode: 'BLOCKED',
        reason: 'TRIAL_EXPIRED',
        source: 'TRIAL_GRANT',
        subscriptionStatus: 'EXPIRED',
      },
      trial: { remainingMs: 0, resetsOnReconnect: false },
    })
    const ended = await center.store.listNotifications(userId, 20)
    expect(ended.items.some((item) => item.dedupKey.includes('TRIAL_EXPIRED'))).toBe(true)

    const dashboard = await call(api.app, 'GET', `/workspaces/${workspaceId}/dashboard`, { token })
    expect(dashboard.status).toBe(403)
    const billingGet = await call(
      api.app,
      'GET',
      `/workspaces/${workspaceId}/billing/subscription`,
      { token },
    )
    expect(billingGet.status).toBe(200)

    const checkout = await call<ApiErrorDto>(
      api.app,
      'POST',
      `/workspaces/${workspaceId}/revenue-control/checkout`,
      {
        token,
        body: {
          planCode: 'START',
          billingPeriod: 'MONTH',
          integrationSlotQuantity: 0,
          aiRequestPackQuantity: 0,
        },
      },
    )
    expect([400, 409, 503]).toContain(checkout.status)
    expect(JSON.stringify(checkout.body)).not.toMatch(/STRIPE/i)
  })
})
