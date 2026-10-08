import type { PhoneVerificationProvider, PhoneVerificationResult } from '@aera/auth'
import type { ApiErrorDto, AuthSessionDto } from '@aera/contracts'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const KEY = Buffer.alloc(32, 11).toString('base64')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  corsOrigins: ['https://aera.example.com'],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}

let clock = new Date('2026-10-08T18:00:00.000Z')
const now = () => clock
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
let requestSequence = 0
let failSend = false
const codes = new Map<string, string>()

const phoneVerificationProvider: PhoneVerificationProvider = {
  async sendVerification() {
    if (failSend) throw new Error('simulated Gateway failure')
    const requestId = `req_${++requestSequence}`
    codes.set(requestId, '123456')
    return { requestId }
  },
  async checkVerification({ requestId, code }): Promise<PhoneVerificationResult> {
    const expected = codes.get(requestId)
    if (!expected) return 'expired'
    return code === expected ? 'valid' : 'invalid'
  },
}

async function call<T>(method: string, path: string, body?: unknown) {
  const response = await api.app.request(`/v1${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'x-aera-client': 'phone-registration-test',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as T, text }
}

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    now,
    scrypt: FAST,
    database: pg,
    phoneVerificationProvider,
  })
}, 60_000)

afterAll(async () => pg.close())

describe('phone registration HTTP flow', () => {
  it('registers without exposing a session or provider request id, then verifies and logs in', async () => {
    const registered = await call<{
      user: { id: string; email: string; displayName: string }
      verificationRequired: boolean
    }>('POST', '/auth/phone-registration/register', {
      email: 'phone-http@example.com',
      phone: '+79991234567',
      password: 'long enough password',
      displayName: 'Phone HTTP',
    })

    expect(registered.status).toBe(201)
    expect(registered.body).toEqual({
      user: expect.objectContaining({
        email: 'phone-http@example.com',
        displayName: 'Phone HTTP',
      }),
      verificationRequired: true,
    })
    expect(registered.text).not.toContain('accessToken')
    expect(registered.text).not.toContain('refreshToken')
    expect(registered.text).not.toContain('requestId')

    const blocked = await call<ApiErrorDto>('POST', '/auth/login', {
      email: 'phone-http@example.com',
      password: 'long enough password',
    })
    expect(blocked.status).toBe(403)
    expect(blocked.body.error.code).toBe('VERIFICATION_REQUIRED')

    const invalid = await call<ApiErrorDto>('POST', '/auth/phone-registration/verify', {
      email: 'phone-http@example.com',
      code: '654321',
    })
    expect(invalid.status).toBe(400)
    expect(invalid.body.error.code).toBe('INVALID_PHONE_CODE')

    const verified = await call<{ verified: boolean; email: string }>(
      'POST',
      '/auth/phone-registration/verify',
      { email: 'phone-http@example.com', code: '123456' },
    )
    expect(verified).toEqual({
      status: 200,
      body: { verified: true, email: 'phone-http@example.com' },
      text: JSON.stringify({ verified: true, email: 'phone-http@example.com' }),
    })

    const login = await call<AuthSessionDto>('POST', '/auth/login', {
      email: 'phone-http@example.com',
      password: 'long enough password',
    })
    expect(login.status).toBe(200)
    expect(login.body.user.email).toBe('phone-http@example.com')
  })

  it('does not reveal a pending account when recovery password is wrong', async () => {
    await call('POST', '/auth/phone-registration/register', {
      email: 'pending-private@example.com',
      phone: '+79991234568',
      password: 'long enough password',
      displayName: 'Pending Private',
    })

    const correction = await call<ApiErrorDto>('POST', '/auth/phone-registration/register', {
      email: 'pending-private@example.com',
      phone: '+79991234569',
      password: 'wrong password!!',
      displayName: 'Pending Private',
    })
    expect(correction.status).toBe(400)
    expect(correction.body.error.code).toBe('REGISTRATION_FAILED')
    expect(correction.text).not.toContain('INVALID_CREDENTIALS')
  })

  it('keeps resend enumeration-safe even when the Gateway delivery call fails', async () => {
    await call('POST', '/auth/phone-registration/register', {
      email: 'resend-phone@example.com',
      phone: '+79991234570',
      password: 'long enough password',
      displayName: 'Resend Phone',
    })
    clock = new Date(clock.getTime() + 61_000)
    failSend = true
    try {
      const resend = await call<{ accepted: boolean }>('POST', '/auth/phone-registration/resend', {
        email: 'resend-phone@example.com',
      })
      expect(resend.status).toBe(202)
      expect(resend.body).toEqual({ accepted: true })

      const unknown = await call<{ accepted: boolean }>('POST', '/auth/phone-registration/resend', {
        email: 'unknown-phone@example.com',
      })
      expect(unknown.status).toBe(202)
      expect(unknown.body).toEqual({ accepted: true })
    } finally {
      failSend = false
    }
  })
})
