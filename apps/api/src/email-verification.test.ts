import type { VerificationEmail } from '@aera/auth'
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

  it('blocks account access until a one-time verification token is consumed', async () => {
    const registered = await call<AuthSessionDto>('POST', '/auth/register', {
      body: {
        email: 'verify@example.com',
        password: 'long enough password',
        displayName: 'Verify',
      },
    })
    expect(registered.status).toBe(201)
    const delivery = delivered.get('verify@example.com')
    expect(delivery?.token).toMatch(/^aev_/)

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
      { body: { token: delivery!.token } },
    )
    expect(verified).toEqual({
      status: 200,
      body: { verified: true, email: 'verify@example.com' },
    })
    expect((await call('GET', '/me', { token: registered.body.accessToken })).status).toBe(200)

    const replay = await call<ApiErrorDto>('POST', '/auth/email-verification/verify', {
      body: { token: delivery!.token },
    })
    expect(replay.status).toBe(400)
    expect(replay.body.error.code).toBe('INVALID_VERIFICATION_TOKEN')
  })

  it('replaces the challenge on resend and does not reveal unknown addresses', async () => {
    await call<AuthSessionDto>('POST', '/auth/register', {
      body: {
        email: 'resend@example.com',
        password: 'long enough password',
        displayName: 'Resend',
      },
    })
    const first = delivered.get('resend@example.com')!.token
    clock = new Date(clock.getTime() + 61_000)

    expect(
      (
        await call('POST', '/auth/email-verification/resend', {
          body: { email: 'resend@example.com' },
        })
      ).status,
    ).toBe(202)
    const second = delivered.get('resend@example.com')!.token
    expect(second).not.toBe(first)

    const oldToken = await call<ApiErrorDto>('POST', '/auth/email-verification/verify', {
      body: { token: first },
    })
    expect(oldToken.status).toBe(400)
    expect(oldToken.body.error.code).toBe('INVALID_VERIFICATION_TOKEN')

    expect(
      (
        await call('POST', '/auth/email-verification/resend', {
          body: { email: 'unknown@example.com' },
        })
      ).status,
    ).toBe(202)
  })
})
