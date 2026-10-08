import type { VerificationEmail } from '@aera/auth'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import type {
  ApiErrorDto,
  AuthConfigDto,
  AuthSessionDto,
  MeDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'
import { ConfigError, loadApiConfig } from './config'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const KEY = Buffer.alloc(32, 9).toString('base64')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  corsOrigins: ['tauri://localhost'],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}

let clock = new Date('2026-09-24T10:00:00.000Z')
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

const register = (app: App, email: string, password = 'long enough password') =>
  call<AuthSessionDto>(app, 'POST', '/auth/register', {
    body: { email, password, displayName: email.split('@')[0] },
  })

const createWorkspace = (app: App, token: string, name: string) =>
  call<WorkspaceSummaryDto>(app, 'POST', '/workspaces', {
    token,
    body: { name, baseCurrency: 'RUB', timezone: 'Europe/Moscow', expectedBusinessSources: 2 },
  })

const autoVerifyMailer = {
  async sendVerification(input: VerificationEmail) {
    await api.auth.verifyEmail(input.token)
  },
}

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    now,
    scrypt: FAST,
    database: pg,
    verificationMailer: autoVerifyMailer,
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
      AERA_AUTH_PROVIDER: 'password',
      AERA_AUTH_REGISTRATION: 'open',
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
    expect(() => loadApiConfig({ ...complete, AERA_AUTH_PROVIDER: 'demo' })).toThrow(ConfigError)
    expect(() => loadApiConfig({ ...complete, AERA_API_CORS_ORIGINS: '*' })).toThrow(ConfigError)
    expect(() => loadApiConfig({ AERA_ENV: 'staging' })).toThrow(/Unknown AERA_ENV/)
    expect(() => loadApiConfig({ ...complete, AERA_REST_EGRESS_ALLOWLIST: '*' })).toThrow(
      ConfigError,
    )
    const telegram = {
      ...complete,
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_PUBLIC_BASE_URL: 'https://aera-api.example.com',
      TELEGRAM_WEBHOOK_SECRET: 'webhook-secret-123456',
    }
    expect(loadApiConfig(telegram).telegram?.updateMode).toBe('webhook')
    expect(
      loadApiConfig({ ...telegram, TELEGRAM_UPDATE_MODE: 'polling' }).telegram?.updateMode,
    ).toBe('polling')
    expect(() => loadApiConfig({ ...telegram, TELEGRAM_UPDATE_MODE: 'push' })).toThrow(
      /TELEGRAM_UPDATE_MODE/,
    )
    const allow = loadApiConfig({ ...complete, AERA_REST_EGRESS_ALLOWLIST: 'erp.corp:8443' })
    expect(allow.mode === 'production' && allow.production.restEgress.allowlist).toEqual([
      'erp.corp:8443',
    ])
  })
})

describe('auth over HTTP (PostgreSQL)', () => {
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
      verificationMailer: autoVerifyMailer,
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

  it('denies cross-workspace access and keeps viewers read-only', async () => {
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
      role: 'viewer',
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

    const owner = await call<WorkspaceSummaryDto>(api.app, 'PATCH', `/workspaces/${wsA.id}`, {
      token: a.accessToken,
      body: { expectedBusinessSources: 3 },
    })
    expect(owner.body.expectedBusinessSources).toBe(3)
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
