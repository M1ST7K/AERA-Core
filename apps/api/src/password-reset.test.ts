import {
  verificationCodeFromToken,
  type PasswordResetEmail,
  type VerificationEmail,
} from '@aera/auth'
import type { ApiErrorDto, AuthSessionDto } from '@aera/contracts'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'
import { registerPasswordResetRoutes } from './password-reset'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const KEY = Buffer.alloc(32, 9).toString('base64')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  corsOrigins: ['https://aera.example.com'],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}

let clock = new Date('2026-10-11T00:00:00.000Z')
const now = () => clock
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
const verification = new Map<string, VerificationEmail>()
const resets = new Map<string, PasswordResetEmail>()

async function call<T>(method: string, path: string, body?: unknown, token?: string) {
  const response = await api.app.request(`/v1${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'x-aera-client': 'password-reset-test',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as T }
}

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    now,
    scrypt: FAST,
    database: pg,
    verificationMailer: {
      sendVerification: async (input) => {
        verification.set(input.email, input)
      },
    },
  })
  registerPasswordResetRoutes(api.app, {
    auth: api.auth,
    now,
    mailer: {
      sendPasswordReset: async (input) => {
        resets.set(input.email, input)
      },
    },
  })
}, 60_000)

afterAll(async () => pg.close())

describe('password reset HTTP flow', () => {
  it('is enumeration-safe and atomically replaces the password while revoking sessions', async () => {
    const registered = await call<AuthSessionDto>('POST', '/auth/register', {
      email: 'recover@example.com',
      password: 'old password value',
      displayName: 'Recover',
    })
    expect(registered.status).toBe(201)
    const verify = verification.get('recover@example.com')!
    const code = verificationCodeFromToken(verify.token)!
    expect(
      (
        await call('POST', '/auth/email-verification/verify', {
          email: 'recover@example.com',
          code,
        })
      ).status,
    ).toBe(200)

    const second = await call<AuthSessionDto>('POST', '/auth/login', {
      email: 'recover@example.com',
      password: 'old password value',
    })
    expect(second.status).toBe(200)

    const unknown = await call<{ accepted: boolean }>('POST', '/auth/password-reset/request', {
      email: 'missing@example.com',
    })
    expect(unknown).toEqual({ status: 202, body: { accepted: true } })
    expect(resets.has('missing@example.com')).toBe(false)

    const requested = await call<{ accepted: boolean }>('POST', '/auth/password-reset/request', {
      email: 'recover@example.com',
    })
    expect(requested).toEqual({ status: 202, body: { accepted: true } })
    const reset = resets.get('recover@example.com')!
    expect(reset.token).toMatch(/^apr_[A-Za-z0-9_-]+$/)
    expect(Date.parse(reset.expiresAt) - clock.getTime()).toBe(30 * 60_000)

    const invalid = await call<ApiErrorDto>('POST', '/auth/password-reset/confirm', {
      token: `${reset.token}x`,
      password: 'new password value',
    })
    expect(invalid.status).toBe(400)
    expect(invalid.body.error.code).toBe('PASSWORD_RESET_INVALID')

    const confirmed = await call('POST', '/auth/password-reset/confirm', {
      token: reset.token,
      password: 'new password value',
    })
    expect(confirmed.status).toBe(204)

    for (const accessToken of [registered.body.accessToken, second.body.accessToken]) {
      const oldSession = await call<ApiErrorDto>('GET', '/me', undefined, accessToken)
      expect(oldSession.status).toBe(401)
      expect(oldSession.body.error.code).toBe('SESSION_REVOKED')
    }

    const oldPassword = await call<ApiErrorDto>('POST', '/auth/login', {
      email: 'recover@example.com',
      password: 'old password value',
    })
    expect(oldPassword.status).toBe(401)

    const newPassword = await call<AuthSessionDto>('POST', '/auth/login', {
      email: 'recover@example.com',
      password: 'new password value',
    })
    expect(newPassword.status).toBe(200)

    const replay = await call<ApiErrorDto>('POST', '/auth/password-reset/confirm', {
      token: reset.token,
      password: 'another password value',
    })
    expect(replay.status).toBe(400)
    expect(replay.body.error.code).toBe('PASSWORD_RESET_INVALID')
  }, 60_000)

  it('expires a recovery token after thirty minutes', async () => {
    const registered = await call<AuthSessionDto>('POST', '/auth/register', {
      email: 'reset-expired@example.com',
      password: 'initial password value',
      displayName: 'Expired Reset',
    })
    expect(registered.status).toBe(201)
    const delivery = verification.get('reset-expired@example.com')!
    await call('POST', '/auth/email-verification/verify', {
      email: 'reset-expired@example.com',
      code: verificationCodeFromToken(delivery.token),
    })
    await call('POST', '/auth/password-reset/request', { email: 'reset-expired@example.com' })
    const reset = resets.get('reset-expired@example.com')!
    clock = new Date(clock.getTime() + 30 * 60_000 + 1)

    const expired = await call<ApiErrorDto>('POST', '/auth/password-reset/confirm', {
      token: reset.token,
      password: 'new password value',
    })
    expect(expired.status).toBe(400)
    expect(expired.body.error.code).toBe('PASSWORD_RESET_INVALID')
  }, 60_000)
})
