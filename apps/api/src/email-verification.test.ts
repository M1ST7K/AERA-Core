import { verificationCodeFromToken, type VerificationEmail } from '@aera/auth'
import type { ApiErrorDto, AuthSessionDto } from '@aera/contracts'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const KEY = Buffer.alloc(32, 7).toString('base64')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  corsOrigins: ['https://aera.example.com'],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}

let clock = new Date('2026-10-06T08:00:00.000Z')
const now = () => clock
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
const delivered = new Map<string, VerificationEmail>()

const mailer = {
  sendVerification: async (input: VerificationEmail) => {
    delivered.set(input.email, input)
  },
}

async function call<T>(
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {},
) {
  const response = await api.app.request(`/v1${path}`, {
    method,
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      'x-aera-client': 'verification-test',
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as T }
}

async function registerAndVerify(email: string, displayName: string): Promise<AuthSessionDto> {
  const registered = await call<AuthSessionDto>('POST', '/auth/register', {
    body: { email, password: 'long enough password', displayName },
  })
  expect(registered.status).toBe(201)
  const code = verificationCodeFromToken(delivered.get(email)!.token)!
  const verified = await call<{ verified: boolean; email: string }>(
    'POST',
    '/auth/email-verification/verify',
    { body: { email, code } },
  )
  expect(verified.status).toBe(200)
  const login = await call<AuthSessionDto>('POST', '/auth/login', {
    body: { email, password: 'long enough password' },
  })
  expect(login.status).toBe(200)
  return login.body
}

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    now,
    scrypt: FAST,
    database: pg,
    verificationMailer: mailer,
  })
}, 60_000)

afterAll(async () => pg.close())

describe('email verification HTTP flow', () => {
  it('fails before opening the production database when verification email is not configured', async () => {
    await expect(bootstrapProductionApi(CONFIG)).rejects.toThrow(
      'Production email verification transport is required',
    )
  })

  it('blocks account access until a one-time six-digit code is consumed', async () => {
    const registered = await call<AuthSessionDto>('POST', '/auth/register', {
      body: {
        email: 'verify@example.com',
        password: 'long enough password',
        displayName: 'Verify',
      },
    })
    expect(registered.status).toBe(201)
    const delivery = delivered.get('verify@example.com')
    const code = verificationCodeFromToken(delivery!.token)
    expect(code).toMatch(/^\d{6}$/)
    expect(Date.parse(delivery!.expiresAt) - clock.getTime()).toBe(10 * 60_000)

    const before = await call<ApiErrorDto>('GET', '/me', {
      token: registered.body.accessToken,
    })
    expect(before.status).toBe(403)
    expect(before.body.error.code).toBe('EMAIL_NOT_VERIFIED')

    const refresh = await call<ApiErrorDto>('POST', '/auth/refresh', {
      body: { refreshToken: registered.body.refreshToken },
    })
    expect(refresh.status).toBe(403)
    expect(refresh.body.error.code).toBe('EMAIL_NOT_VERIFIED')

    const verified = await call<{ verified: boolean; email: string }>(
      'POST',
      '/auth/email-verification/verify',
      { body: { email: 'verify@example.com', code } },
    )
    expect(verified).toEqual({
      status: 200,
      body: { verified: true, email: 'verify@example.com' },
    })
    const staleAccess = await call<ApiErrorDto>('GET', '/me', { token: registered.body.accessToken })
    expect(staleAccess.status).toBe(401)
    expect(staleAccess.body.error.code).toBe('SESSION_REVOKED')
    const staleRefresh = await call<ApiErrorDto>('POST', '/auth/refresh', {
      body: { refreshToken: registered.body.refreshToken },
    })
    expect(staleRefresh.status).toBe(401)
    expect(staleRefresh.body.error.code).toBe('SESSION_REVOKED')
    const signedIn = await call<AuthSessionDto>('POST', '/auth/login', {
      body: { email: 'verify@example.com', password: 'long enough password' },
    })
    expect(signedIn.status).toBe(200)
    expect((await call('GET', '/me', { token: signedIn.body.accessToken })).status).toBe(200)

    const replay = await call<ApiErrorDto>('POST', '/auth/email-verification/verify', {
      body: { email: 'verify@example.com', code },
    })
    expect(replay.status).toBe(400)
    expect(replay.body.error.code).toBe('INVALID_VERIFICATION_TOKEN')
  })

  it('expires a code after ten minutes', async () => {
    await call<AuthSessionDto>('POST', '/auth/register', {
      body: {
        email: 'expired@example.com',
        password: 'long enough password',
        displayName: 'Expired',
      },
    })
    const code = verificationCodeFromToken(delivered.get('expired@example.com')!.token)!
    clock = new Date(clock.getTime() + 10 * 60_000 + 1)

    const result = await call<ApiErrorDto>('POST', '/auth/email-verification/verify', {
      body: { email: 'expired@example.com', code },
    })
    expect(result.status).toBe(400)
    expect(result.body.error.code).toBe('INVALID_VERIFICATION_TOKEN')
  })

  it('replaces the challenge on resend and does not reveal unknown addresses', async () => {
    await call<AuthSessionDto>('POST', '/auth/register', {
      body: {
        email: 'resend@example.com',
        password: 'long enough password',
        displayName: 'Resend',
      },
    })
    const first = verificationCodeFromToken(delivered.get('resend@example.com')!.token)!
    clock = new Date(clock.getTime() + 61_000)

    expect(
      (
        await call('POST', '/auth/email-verification/resend', {
          body: { email: 'resend@example.com' },
        })
      ).status,
    ).toBe(202)
    const second = verificationCodeFromToken(delivered.get('resend@example.com')!.token)!

    const oldCode = await call<ApiErrorDto>('POST', '/auth/email-verification/verify', {
      body: { email: 'resend@example.com', code: first },
    })
    expect(oldCode.status).toBe(400)
    expect(oldCode.body.error.code).toBe('INVALID_VERIFICATION_TOKEN')

    expect(
      (
        await call('POST', '/auth/email-verification/resend', {
          body: { email: 'unknown@example.com' },
        })
      ).status,
    ).toBe(202)

    expect(second).toMatch(/^\d{6}$/)
  })

  it('keeps legacy verification links valid for challenges issued before the code rollout', async () => {
    await call<AuthSessionDto>('POST', '/auth/register', {
      body: {
        email: 'legacy@example.com',
        password: 'long enough password',
        displayName: 'Legacy',
      },
    })
    const token = delivered.get('legacy@example.com')!.token
    const verified = await call<{ verified: boolean; email: string }>(
      'POST',
      '/auth/email-verification/verify',
      { body: { token } },
    )
    expect(verified.status).toBe(200)
  })
})

describe('account session security HTTP flow', () => {
  it('lists only active owner sessions and revokes one immediately', async () => {
    const first = await registerAndVerify('sessions@example.com', 'Sessions')
    const secondLogin = await call<AuthSessionDto>('POST', '/auth/login', {
      body: { email: 'sessions@example.com', password: 'long enough password' },
    })
    expect(secondLogin.status).toBe(200)

    const listed = await call<{
      sessions: Array<{
        id: string
        client: string
        createdAt: string
        lastUsedAt: string
        expiresAt: string
        current: boolean
      }>
    }>('GET', '/auth/sessions', { token: secondLogin.body.accessToken })
    expect(listed.status).toBe(200)
    expect(listed.body.sessions).toHaveLength(2)
    expect(listed.body.sessions.filter((session) => session.current)).toHaveLength(1)
    expect(listed.body.sessions.every((session) => session.client === 'verification-test')).toBe(
      true,
    )

    const oldSession = listed.body.sessions.find((session) => !session.current)!
    expect(
      (
        await call('DELETE', `/auth/sessions/${oldSession.id}`, {
          token: secondLogin.body.accessToken,
        })
      ).status,
    ).toBe(204)

    const revoked = await call<ApiErrorDto>('GET', '/me', { token: first.accessToken })
    expect(revoked.status).toBe(401)
    expect(revoked.body.error.code).toBe('SESSION_REVOKED')

    const after = await call<{ sessions: Array<{ id: string }> }>('GET', '/auth/sessions', {
      token: secondLogin.body.accessToken,
    })
    expect(after.body.sessions).toHaveLength(1)
  })

  it('does not reveal or revoke another users session', async () => {
    const owner = await registerAndVerify('owner-sessions@example.com', 'Owner')
    const other = await registerAndVerify('other-sessions@example.com', 'Other')
    const ownerSessions = await call<{ sessions: Array<{ id: string; current: boolean }> }>(
      'GET',
      '/auth/sessions',
      { token: owner.accessToken },
    )
    const ownerSessionId = ownerSessions.body.sessions.find((session) => session.current)!.id

    const crossAccount = await call<ApiErrorDto>('DELETE', `/auth/sessions/${ownerSessionId}`, {
      token: other.accessToken,
    })
    expect(crossAccount.status).toBe(404)
    expect(crossAccount.body.error.code).toBe('SESSION_NOT_FOUND')
    expect((await call('GET', '/me', { token: owner.accessToken })).status).toBe(200)
  })
})
