import { createHmac } from 'node:crypto'
import { MemoryAuthDelivery } from '@aera/auth'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import type {
  ApiErrorDto,
  AuthConfigDto,
  AuthSessionDto,
  AuthSessionsDto,
  BootstrapDto,
  MeDto,
  RegistrationResultDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'
import { ConfigError, loadApiConfig } from './config'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const KEY = Buffer.alloc(32, 9).toString('base64')
const SECURITY_KEY = Buffer.alloc(32, 7).toString('base64')
const WEB_PROXY_KEY = Buffer.alloc(32, 8).toString('base64')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  securityHashKeyBase64: SECURITY_KEY,
  webProxyKeyBase64: WEB_PROXY_KEY,
  corsOrigins: ['tauri://localhost'],
  auth: {
    provider: 'password',
    registrationOpen: true,
    email: {
      apiKey: 're_test',
      from: 'AERA <auth@example.com>',
      publicAppUrl: 'https://app.example.com',
    },
  },
  restEgress: { allowlist: [] },
}

let clock = new Date('2026-09-24T10:00:00.000Z')
const now = () => clock
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
let delivery: MemoryAuthDelivery

type App = typeof api.app

const call = async <T>(
  app: App,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-aera-client': 'desktop/test',
      'x-aera-device-id': 'device-test-default',
      ...options.headers,
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T }
}

const rawRegister = (app: App, email: string, password = 'long enough password') =>
  call<RegistrationResultDto>(app, 'POST', '/auth/register', {
    body: { email, password, firstName: email.split('@')[0] },
  })

const verificationTokenFor = (email: string) => {
  const message = [...delivery.verification]
    .reverse()
    .find((item) => item.email === email.toLowerCase())
  if (!message) throw new Error(`missing verification delivery for ${email}`)
  return message.token
}

const resetTokenFor = (email: string) => {
  const message = [...delivery.passwordReset]
    .reverse()
    .find((item) => item.email === email.toLowerCase())
  if (!message) throw new Error(`missing password reset delivery for ${email}`)
  return message.token
}

const register = async (app: App, email: string, password = 'long enough password') => {
  const created = await rawRegister(app, email, password)
  if (created.status === 201) {
    const verified = await call(app, 'POST', '/auth/verify-email', {
      body: { token: verificationTokenFor(email) },
    })
    if (verified.status !== 200) throw new Error(`verification failed for ${email}`)
  }
  return created
}

const createWorkspace = (app: App, token: string, name: string) =>
  call<WorkspaceSummaryDto>(app, 'POST', '/workspaces', {
    token,
    body: { name, baseCurrency: 'RUB', timezone: 'Europe/Moscow', expectedBusinessSources: 2 },
  })

beforeAll(async () => {
  pg = await createPgliteDb()
  delivery = new MemoryAuthDelivery()
  api = await bootstrapProductionApi(CONFIG, {
    now,
    scrypt: FAST,
    database: pg,
    authDelivery: delivery,
  })
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('production composition', () => {
  it('has no demo user, no demo session and no demo workspace', async () => {
    expect((await call<AuthConfigDto>(api.app, 'GET', '/auth/config')).body).toEqual({
      registrationOpen: true,
      demoAvailable: false,
    })
    expect((await call(api.app, 'POST', '/auth/demo-session')).status).toBe(404)
    expect(await api.runtime.store.listWorkspaceIds()).not.toContain(DEMO_WORKSPACE_ID)
    expect(await api.auth.store.getUser('user_demo_owner')).toBeUndefined()
  })

  it('fails closed when production configuration is missing', () => {
    const complete = {
      AERA_ENV: 'production',
      AERA_BUILD_SHA: 'abcdef1234567',
      DATABASE_URL: 'postgres://db/aera',
      AERA_CREDENTIALS_KEY: KEY,
      AERA_SECURITY_HASH_KEY: SECURITY_KEY,
      AERA_WEB_PROXY_KEY: WEB_PROXY_KEY,
      AERA_AUTH_PROVIDER: 'password',
      AERA_AUTH_REGISTRATION: 'open',
      AERA_AUTH_EMAIL_PROVIDER: 'resend',
      AERA_RESEND_API_KEY: 're_test',
      AERA_AUTH_EMAIL_FROM: 'AERA <auth@example.com>',
      AERA_PUBLIC_APP_URL: 'https://app.example.com',
      AERA_API_CORS_ORIGINS: 'tauri://localhost,https://tauri.localhost',
    }
    const traced = loadApiConfig({ ...complete, AERA_BUILD_SHA: 'ABCDEF1234567' })
    expect(traced.mode).toBe('production')
    expect(traced.buildSha).toBe('abcdef1234567')
    expect(() => loadApiConfig({ ...complete, AERA_BUILD_SHA: 'latest' })).toThrow(/AERA_BUILD_SHA/)
    for (const key of Object.keys(complete).filter((k) => k !== 'AERA_ENV')) {
      expect(() => loadApiConfig({ ...complete, [key]: undefined }), key).toThrow(ConfigError)
    }
    expect(() => loadApiConfig({ ...complete, AERA_CREDENTIALS_KEY: 'c2hvcnQ=' })).toThrow(
      /32 bytes/,
    )
    expect(() => loadApiConfig({ ...complete, AERA_SECURITY_HASH_KEY: 'c2hvcnQ=' })).toThrow(
      /32 bytes/,
    )
    expect(() =>
      loadApiConfig({ ...complete, AERA_SECURITY_HASH_KEY: complete.AERA_CREDENTIALS_KEY }),
    ).toThrow(/independent/)
    expect(() => loadApiConfig({ ...complete, AERA_WEB_PROXY_KEY: 'c2hvcnQ=' })).toThrow(/32 bytes/)
    expect(() =>
      loadApiConfig({ ...complete, AERA_WEB_PROXY_KEY: complete.AERA_SECURITY_HASH_KEY }),
    ).toThrow(/independent/)
    expect(() => loadApiConfig({ ...complete, AERA_AUTH_PROVIDER: 'demo' })).toThrow(ConfigError)
    expect(() => loadApiConfig({ ...complete, AERA_AUTH_EMAIL_PROVIDER: 'smtp' })).toThrow(
      ConfigError,
    )
    expect(() =>
      loadApiConfig({ ...complete, AERA_PUBLIC_APP_URL: 'http://app.example.com' }),
    ).toThrow(/HTTPS origin/)
    expect(() => loadApiConfig({ ...complete, AERA_API_CORS_ORIGINS: '*' })).toThrow(ConfigError)
    expect(() => loadApiConfig({ AERA_ENV: 'staging' })).toThrow(/Unknown AERA_ENV/)
    expect(() => loadApiConfig({ ...complete, AERA_REST_EGRESS_ALLOWLIST: '*' })).toThrow(
      ConfigError,
    )
    const allow = loadApiConfig({ ...complete, AERA_REST_EGRESS_ALLOWLIST: 'erp.corp:8443' })
    expect(allow.mode === 'production' && allow.production.restEgress.allowlist).toEqual([
      'erp.corp:8443',
    ])
  })
})

describe('auth over HTTP (PostgreSQL)', () => {
  it('accepts browser metadata only through the signed website proxy context', async () => {
    const email = 'signed-web@example.com'
    const timestamp = String(Math.floor(clock.getTime() / 1_000))
    const ip = '203.0.113.42'
    const userAgent = 'Mozilla/5.0 Signed Browser'
    const deviceId = 'web_12345678901234567890'
    const signature = createHmac('sha256', Buffer.from(WEB_PROXY_KEY, 'base64'))
      .update(`${timestamp}\n${ip}\n${userAgent}\n${deviceId}`)
      .digest('hex')

    const created = await call<RegistrationResultDto>(api.app, 'POST', '/auth/register', {
      body: { email, password: 'long enough password', firstName: 'Web' },
      headers: {
        'x-aera-client': 'web/aera-website',
        'x-aera-device-id': deviceId,
        'x-aera-web-ip': ip,
        'x-aera-web-user-agent': userAgent,
        'x-aera-web-timestamp': timestamp,
        'x-aera-web-signature': signature,
        'x-real-ip': '127.0.0.1',
      },
    })
    expect(created.status).toBe(201)
    const stored = await api.auth.store.getSession(created.body.sessionId)
    expect(stored?.deviceId).toBe(deviceId)
    expect(stored?.userAgent).toBe(userAgent)
    expect(stored?.ipHash).toBe(api.auth.hashIdentifier(ip))
    expect(stored?.ipHash).not.toBe(api.auth.hashIdentifier('127.0.0.1'))

    const rejected = await call<ApiErrorDto>(api.app, 'POST', '/auth/login', {
      body: { email, password: 'long enough password' },
      headers: {
        'x-aera-client': 'web/aera-website',
        'x-aera-device-id': deviceId,
        'x-aera-web-ip': ip,
        'x-aera-web-user-agent': userAgent,
        'x-aera-web-timestamp': timestamp,
        'x-aera-web-signature': '0'.repeat(64),
      },
    })
    expect(rejected.status).toBe(403)
    expect(rejected.body.error.code).toBe('INVALID_PROXY_CONTEXT')
  })

  it('keeps a new account tenant-blocked until its one-time email verification succeeds', async () => {
    const email = 'unverified@example.com'
    const created = await rawRegister(api.app, email)
    expect(created.status).toBe(201)
    expect(created.body.emailVerificationRequired).toBe(true)
    expect(created.body.verificationDelivery).toBe('sent')
    expect(created.body.user.emailVerifiedAt).toBeNull()

    const me = await call<MeDto>(api.app, 'GET', '/me', { token: created.body.accessToken })
    expect(me.status).toBe(200)
    expect(me.body.user.emailVerifiedAt).toBeNull()

    const blocked = await createWorkspace(api.app, created.body.accessToken, 'Too early')
    expect(blocked.status).toBe(403)
    expect((blocked.body as unknown as ApiErrorDto).error.code).toBe('EMAIL_NOT_VERIFIED')

    const token = verificationTokenFor(email)
    const verified = await call<{ verified: true }>(api.app, 'POST', '/auth/verify-email', {
      body: { token },
    })
    expect(verified.status).toBe(200)

    const replay = await call<ApiErrorDto>(api.app, 'POST', '/auth/verify-email', {
      body: { token },
    })
    expect(replay.status).toBe(400)
    expect(replay.body.error.code).toBe('EMAIL_VERIFICATION_INVALID')

    expect((await createWorkspace(api.app, created.body.accessToken, 'Verified')).status).toBe(201)
  })

  it('password reset is non-enumerating, one-time, and revokes existing sessions', async () => {
    const email = 'reset@example.com'
    const { body: first } = await register(api.app, email)
    const second = await call<AuthSessionDto>(api.app, 'POST', '/auth/login', {
      body: { email, password: 'long enough password' },
      headers: { 'x-aera-device-id': 'device-reset-second' },
    })
    expect(second.status).toBe(200)

    const known = await call(api.app, 'POST', '/auth/password-reset/request', {
      body: { email },
    })
    const unknown = await call(api.app, 'POST', '/auth/password-reset/request', {
      body: { email: 'nobody-reset@example.com' },
    })
    expect(known.status).toBe(202)
    expect(unknown.status).toBe(202)

    const token = resetTokenFor(email)
    const confirmed = await call(api.app, 'POST', '/auth/password-reset/confirm', {
      body: { token, password: 'brand new long password' },
    })
    expect(confirmed.status).toBe(204)

    const replay = await call<ApiErrorDto>(api.app, 'POST', '/auth/password-reset/confirm', {
      body: { token, password: 'another long password' },
    })
    expect(replay.status).toBe(400)
    expect(replay.body.error.code).toBe('PASSWORD_RESET_INVALID')

    expect((await call(api.app, 'GET', '/me', { token: first.accessToken })).status).toBe(401)
    expect((await call(api.app, 'GET', '/me', { token: second.body.accessToken })).status).toBe(401)

    const oldPassword = await call<ApiErrorDto>(api.app, 'POST', '/auth/login', {
      body: { email, password: 'long enough password' },
    })
    expect(oldPassword.status).toBe(401)

    const newPassword = await call<AuthSessionDto>(api.app, 'POST', '/auth/login', {
      body: { email, password: 'brand new long password' },
    })
    expect(newPassword.status).toBe(200)
  })

  it('lists device sessions, marks the current session and can revoke another device', async () => {
    const email = 'devices@example.com'
    const { body: first } = await register(api.app, email)
    const second = await call<AuthSessionDto>(api.app, 'POST', '/auth/login', {
      body: { email, password: 'long enough password' },
      headers: {
        'x-aera-client': 'web/safari',
        'x-aera-device-id': 'device-iphone',
        'user-agent': 'Mobile Safari test',
      },
    })
    expect(second.status).toBe(200)

    const listed = await call<AuthSessionsDto>(api.app, 'GET', '/auth/sessions', {
      token: first.accessToken,
    })
    expect(listed.status).toBe(200)
    expect(listed.body.sessions).toHaveLength(2)
    expect(listed.body.sessions.find((item) => item.id === first.sessionId)?.current).toBe(true)

    expect(
      (
        await call(api.app, 'DELETE', `/auth/sessions/${second.body.sessionId}`, {
          token: first.accessToken,
        })
      ).status,
    ).toBe(204)

    expect((await call(api.app, 'GET', '/me', { token: second.body.accessToken })).status).toBe(401)
    expect((await call(api.app, 'GET', '/me', { token: first.accessToken })).status).toBe(200)
  })

  it('login success and failure', async () => {
    const created = await register(api.app, 'owner@example.com')
    expect(created.status).toBe(201)
    expect(created.body.user.email).toBe('owner@example.com')
    const ok = await call<AuthSessionDto>(api.app, 'POST', '/auth/login', {
      body: { email: 'OWNER@example.com', password: 'long enough password' },
    })
    expect(ok.status).toBe(200)
    const bad = await call<ApiErrorDto>(api.app, 'POST', '/auth/login', {
      body: { email: 'owner@example.com', password: 'wrong password!!' },
    })
    expect(bad.status).toBe(401)
    expect(bad.body.error.code).toBe('INVALID_CREDENTIALS')
    expect(JSON.stringify(bad.body)).not.toContain('wrong password')
  })

  it('an expired access token answers ACCESS_TOKEN_EXPIRED and refresh restores access', async () => {
    const { body: session } = await register(api.app, 'expiry@example.com')
    clock = new Date(clock.getTime() + 16 * 60_000)
    const expired = await call<ApiErrorDto>(api.app, 'GET', '/me', { token: session.accessToken })
    expect(expired.status).toBe(401)
    expect(expired.body.error.code).toBe('ACCESS_TOKEN_EXPIRED')
    const refreshed = await call<AuthSessionDto>(api.app, 'POST', '/auth/refresh', {
      body: { refreshToken: session.refreshToken },
    })
    expect(refreshed.status).toBe(200)
    expect((await call(api.app, 'GET', '/me', { token: refreshed.body.accessToken })).status).toBe(
      200,
    )
  })

  it('a revoked session gets SESSION_REVOKED', async () => {
    const { body: session } = await register(api.app, 'revoked@example.com')
    const rotated = await call<AuthSessionDto>(api.app, 'POST', '/auth/refresh', {
      body: { refreshToken: session.refreshToken },
    })
    const replay = await call<ApiErrorDto>(api.app, 'POST', '/auth/refresh', {
      body: { refreshToken: session.refreshToken },
    })
    expect(replay.body.error.code).toBe('REFRESH_TOKEN_REUSED')
    const after = await call<ApiErrorDto>(api.app, 'GET', '/me', {
      token: rotated.body.accessToken,
    })
    expect(after.status).toBe(401)
    expect(after.body.error.code).toBe('SESSION_REVOKED')
  })

  it('does not expose duplicate-email registration and rate-limits repeated attempts', async () => {
    await register(api.app, 'private@example.com')
    const duplicate = (await register(api.app, 'PRIVATE@example.com')) as unknown as {
      status: number
      body: ApiErrorDto
    }
    expect(duplicate.status).toBe(400)
    expect(duplicate.body.error.code).toBe('REGISTRATION_FAILED')
    expect(JSON.stringify(duplicate.body)).not.toContain('EMAIL_TAKEN')
    for (let i = 0; i < 3; i++) await register(api.app, 'private@example.com')
    const limited = (await register(api.app, 'private@example.com')) as unknown as {
      status: number
      body: ApiErrorDto
    }
    expect(limited.status).toBe(429)
    expect(limited.body.error.code).toBe('RATE_LIMITED')
  })

  it('disabling the current account revokes every session and blocks login', async () => {
    const { body: session } = await register(api.app, 'disabled@example.com')
    expect((await call(api.app, 'DELETE', '/me', { token: session.accessToken })).status).toBe(204)
    const access = await call<ApiErrorDto>(api.app, 'GET', '/me', { token: session.accessToken })
    expect(access.status).toBe(401)
    expect(access.body.error.code).toBe('ACCOUNT_DISABLED')
    const refresh = await call<ApiErrorDto>(api.app, 'POST', '/auth/refresh', {
      body: { refreshToken: session.refreshToken },
    })
    expect(refresh.status).toBe(401)
    expect(refresh.body.error.code).toBe('ACCOUNT_DISABLED')
    const login = await call<ApiErrorDto>(api.app, 'POST', '/auth/login', {
      body: { email: 'disabled@example.com', password: 'long enough password' },
    })
    expect(login.body.error.code).toBe('INVALID_CREDENTIALS')
  })

  it('logout revokes both tokens', async () => {
    const { body: session } = await register(api.app, 'logout@example.com')
    expect(
      (
        await call(api.app, 'POST', '/auth/logout', {
          token: session.accessToken,
          body: { refreshToken: session.refreshToken },
        })
      ).status,
    ).toBe(204)
    expect((await call(api.app, 'GET', '/me', { token: session.accessToken })).status).toBe(401)
    expect(
      (
        await call(api.app, 'POST', '/auth/refresh', {
          body: { refreshToken: session.refreshToken },
        })
      ).status,
    ).toBe(401)
  })

  it('a restarted API restores the desktop session and the same workspace', async () => {
    const { body: session } = await register(api.app, 'restart@example.com')
    const workspace = await createWorkspace(api.app, session.accessToken, 'Моя компания')
    expect(workspace.status).toBe(201)
    const restarted = await bootstrapProductionApi(CONFIG, {
      now,
      scrypt: FAST,
      database: { db: pg.db, close: async () => {} },
    })
    const restored = await call<AuthSessionDto>(restarted.app, 'POST', '/auth/refresh', {
      body: { refreshToken: session.refreshToken },
    })
    expect(restored.status).toBe(200)
    const me = await call<MeDto>(restarted.app, 'GET', '/me', { token: restored.body.accessToken })
    expect(me.body.workspaces).toEqual([
      expect.objectContaining({
        id: workspace.body.id,
        name: 'Моя компания',
        role: 'owner',
        isDemo: false,
        expectedBusinessSources: 2,
        maxBusinessSources: 3,
      }),
    ])
  })
})

describe('workspaces and authorization', () => {
  it('validates new workspaces field by field', async () => {
    const { body: session } = await register(api.app, 'validate@example.com')
    const bad = await call<ApiErrorDto>(api.app, 'POST', '/workspaces', {
      token: session.accessToken,
      body: { name: '', baseCurrency: 'rubles', timezone: 'Mars/Base', expectedBusinessSources: 4 },
    })
    expect(bad.status).toBe(400)
    expect(bad.body.error.fields).toEqual({
      name: 'REQUIRED',
      baseCurrency: 'INVALID',
      timezone: 'INVALID',
      expectedBusinessSources: 'OUT_OF_RANGE',
    })
  })

  it('bootstraps one selected workspace while preserving multi-workspace ownership', async () => {
    const { body: owner } = await register(api.app, 'multi-workspace@example.com')
    const { body: first } = await createWorkspace(api.app, owner.accessToken, 'First')
    const { body: second } = await createWorkspace(api.app, owner.accessToken, 'Second')

    const bootstrap = await call<BootstrapDto>(
      api.app,
      'GET',
      `/bootstrap?workspaceId=${encodeURIComponent(second.id)}`,
      { token: owner.accessToken },
    )
    expect(bootstrap.status).toBe(200)
    expect(bootstrap.body.state).toBe('WORKSPACE_READY')
    expect(bootstrap.body.organizations.map((item) => item.id).sort()).toEqual(
      [first.id, second.id].sort(),
    )
    expect(bootstrap.body.organization?.id).toBe(second.id)
    expect(bootstrap.body.membership).toMatchObject({
      workspaceId: second.id,
      userId: owner.user.id,
      role: 'owner',
    })
    expect(bootstrap.body.membership?.permissions).toContain('billing.manage')
    expect(bootstrap.body.onboarding).toMatchObject({
      workspaceId: second.id,
      currentStep: 'WORKSPACE_CREATED',
      initialSyncCompleted: false,
    })

    const selectedProvider = await call(
      api.app,
      'POST',
      `/workspaces/${second.id}/onboarding/provider`,
      {
        token: owner.accessToken,
        body: { provider: 'rest' },
      },
    )
    expect(selectedProvider.status).toBe(200)
    const afterSelection = await call<BootstrapDto>(
      api.app,
      'GET',
      `/bootstrap?workspaceId=${encodeURIComponent(second.id)}`,
      { token: owner.accessToken },
    )
    expect(afterSelection.body.onboarding?.currentStep).toBe('CRM_SELECTED')
    expect(afterSelection.body.onboarding?.selectedProvider).toBe('rest')

    const forbiddenSelection = await call<ApiErrorDto>(
      api.app,
      'GET',
      '/bootstrap?workspaceId=ws_not_mine',
      { token: owner.accessToken },
    )
    expect(forbiddenSelection.status).toBe(404)
    expect(forbiddenSelection.body.error.code).toBe('WORKSPACE_NOT_FOUND')
  })

  it('denies cross-workspace access and keeps members read-only', async () => {
    const { body: a } = await register(api.app, 'tenant-a@example.com')
    const { body: b } = await register(api.app, 'tenant-b@example.com')
    const { body: wsA } = await createWorkspace(api.app, a.accessToken, 'A')
    for (const path of ['/dashboard', '/connections', '/revenue']) {
      const res = await call(api.app, 'GET', `/workspaces/${wsA.id}${path}`, {
        token: b.accessToken,
      })
      expect(res.status, path).toBe(404)
    }
    expect(
      (
        await call(api.app, 'PATCH', `/workspaces/${wsA.id}`, {
          token: b.accessToken,
          body: { name: 'hijack' },
        })
      ).status,
    ).toBe(404)

    await api.runtime.store.addMembership({
      workspaceId: wsA.id,
      userId: b.user.id,
      role: 'member',
    })
    expect(
      (await call(api.app, 'GET', `/workspaces/${wsA.id}/dashboard`, { token: b.accessToken }))
        .status,
    ).toBe(200)
    const patch = await call<ApiErrorDto>(api.app, 'PATCH', `/workspaces/${wsA.id}`, {
      token: b.accessToken,
      body: { expectedBusinessSources: 3 },
    })
    expect(patch.status).toBe(403)

    await api.runtime.store.addMembership({
      workspaceId: wsA.id,
      userId: b.user.id,
      role: 'member',
      status: 'suspended',
    })
    expect(
      (await call(api.app, 'GET', `/workspaces/${wsA.id}/dashboard`, { token: b.accessToken }))
        .status,
    ).toBe(404)

    // Role-only updates must never reactivate a suspended membership in PostgreSQL.
    await api.runtime.store.addMembership({
      workspaceId: wsA.id,
      userId: b.user.id,
      role: 'admin',
    })
    const suspendedAfterRoleUpdate = (await api.runtime.store.listMemberships(b.user.id)).find(
      (membership) => membership.workspaceId === wsA.id,
    )
    expect(suspendedAfterRoleUpdate).toMatchObject({ role: 'admin', status: 'suspended' })
    expect(
      (await call(api.app, 'GET', `/workspaces/${wsA.id}/dashboard`, { token: b.accessToken }))
        .status,
    ).toBe(404)

    const owner = await call<WorkspaceSummaryDto>(api.app, 'PATCH', `/workspaces/${wsA.id}`, {
      token: a.accessToken,
      body: { expectedBusinessSources: 3 },
    })
    expect(owner.body.expectedBusinessSources).toBe(3)
  })

  it('fails closed for suspended organizations even with an active owner membership', async () => {
    const { body: owner } = await register(api.app, 'suspended-workspace@example.com')
    const workspaceId = 'ws_suspended_test'
    await api.runtime.store.createWorkspace({
      id: workspaceId,
      name: 'Suspended',
      status: 'suspended',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: {
        maxBusinessConnections: 3,
        maxUsers: 5,
        maxLocations: 3,
        historyDays: 90,
        aiEnabled: false,
        advancedInsights: false,
        exportEnabled: false,
      },
    })
    await api.runtime.store.addMembership({
      workspaceId,
      userId: owner.user.id,
      role: 'owner',
    })

    expect(
      (
        await call(api.app, 'GET', `/workspaces/${workspaceId}/dashboard`, {
          token: owner.accessToken,
        })
      ).status,
    ).toBe(404)

    const selected = await call<ApiErrorDto>(
      api.app,
      'GET',
      `/bootstrap?workspaceId=${workspaceId}`,
      { token: owner.accessToken },
    )
    expect(selected.status).toBe(404)
    expect(selected.body.error.code).toBe('WORKSPACE_NOT_FOUND')
  })

  it('an empty real workspace renders unknown metrics, never zeros', async () => {
    const { body: session } = await register(api.app, 'empty@example.com')
    const { body: ws } = await createWorkspace(api.app, session.accessToken, 'Empty')
    const dashboard = await call<{ kpis: unknown[]; workspace: WorkspaceSummaryDto }>(
      api.app,
      'GET',
      `/workspaces/${ws.id}/dashboard`,
      { token: session.accessToken },
    )
    expect(dashboard.body.workspace.isDemo).toBe(false)
    expect(dashboard.body.kpis).toEqual([])
    const revenue = await call<{ metrics: Array<{ value: number | null; availability: string }> }>(
      api.app,
      'GET',
      `/workspaces/${ws.id}/revenue`,
      { token: session.accessToken },
    )
    for (const metric of revenue.body.metrics) {
      expect(metric.value).toBeNull()
      expect(metric.availability).toBe('unavailable')
    }
  })
})
