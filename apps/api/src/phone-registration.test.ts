import type { PhoneVerificationProvider, PhoneVerificationResult } from '@aera/auth'
import type { ApiErrorDto, AuthSessionDto } from '@aera/contracts'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const KEY = Buffer.alloc(32, 11).toString('base64')
const TRUSTED_LEGAL = {
  termsVersion: 'terms-1.0',
  privacyPolicyVersion: 'privacy-1.0',
} as const
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  corsOrigins: ['https://aera.example.com'],
  auth: { provider: 'password', registrationOpen: true },
  registrationLegalVersions: TRUSTED_LEGAL,
  restEgress: { allowlist: [] },
}
const LEGAL = { legalAccepted: true, ...TRUSTED_LEGAL } as const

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

function registrationBody(
  email: string,
  phone: string,
  password = 'long enough password',
  versions: { termsVersion: string; privacyPolicyVersion: string } = TRUSTED_LEGAL,
) {
  return {
    email,
    phone,
    password,
    displayName: email.split('@')[0],
    legalAccepted: true,
    ...versions,
  }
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
  it('records trusted legal versions, exposes no session/provider id, then verifies and logs in', async () => {
    const acceptedAt = clock.toISOString()
    const registered = await call<{
      user: { id: string; email: string; displayName: string }
      verificationRequired: boolean
    }>(
      'POST',
      '/auth/phone-registration/register',
      registrationBody('phone-http@example.com', '+79991234567'),
    )

    expect(registered.status).toBe(201)
    expect(registered.body).toEqual({
      user: expect.objectContaining({
        email: 'phone-http@example.com',
        displayName: 'phone-http',
      }),
      verificationRequired: true,
    })
    expect(registered.text).not.toContain('accessToken')
    expect(registered.text).not.toContain('refreshToken')
    expect(registered.text).not.toContain('requestId')
    expect(registered.text).not.toContain('termsVersion')

    const stored = await api.auth.store.findUserByEmail('phone-http@example.com')
    expect(stored?.registrationLegalAcceptance).toEqual({
      ...TRUSTED_LEGAL,
      acceptedAt,
    })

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
    expect(verified.status).toBe(200)
    expect(verified.body).toEqual({ verified: true, email: 'phone-http@example.com' })

    const login = await call<AuthSessionDto>('POST', '/auth/login', {
      email: 'phone-http@example.com',
      password: 'long enough password',
    })
    expect(login.status).toBe(200)
    expect(login.body.user.email).toBe('phone-http@example.com')
  })

  it('requires explicit legal acceptance metadata on the public registration route', async () => {
    const missing = await call<ApiErrorDto>('POST', '/auth/phone-registration/register', {
      email: 'no-legal@example.com',
      phone: '+79991234571',
      password: 'long enough password',
      displayName: 'No Legal',
    })
    expect(missing.status).toBe(400)
    expect(missing.body.error.code).toBe('INVALID_BODY')
  })

  it('rejects legal versions that do not match the server-owned production versions', async () => {
    const mismatched = await call<ApiErrorDto>(
      'POST',
      '/auth/phone-registration/register',
      registrationBody('stale-legal@example.com', '+79991234575', 'long enough password', {
        termsVersion: 'terms-2.0',
        privacyPolicyVersion: 'privacy-2.0',
      }),
    )
    expect(mismatched.status).toBe(400)
    expect(mismatched.body.error.code).toBe('INVALID_BODY')
    expect(await api.auth.store.findUserByEmail('stale-legal@example.com')).toBeUndefined()
  })

  it('does not verify an internally-created phone account until legal acceptance is recorded', async () => {
    const internal = await api.auth.registerPhone(
      {
        email: 'no-acceptance@example.com',
        phone: '+79991234572',
        password: 'long enough password',
        displayName: 'No Acceptance',
      },
      'internal-test',
    )
    await api.auth.logout({
      accessToken: internal.session.accessToken,
      refreshToken: internal.session.refreshToken,
    })

    const verify = await call<ApiErrorDto>('POST', '/auth/phone-registration/verify', {
      email: 'no-acceptance@example.com',
      code: '123456',
    })
    expect(verify.status).toBe(400)
    expect(verify.body.error.code).toBe('INVALID_PHONE_CODE')
  })

  it('keeps the first legal acceptance immutable while a pending phone is corrected', async () => {
    const acceptedAt = clock.toISOString()
    await call(
      'POST',
      '/auth/phone-registration/register',
      registrationBody('acceptance@example.com', '+79991234573'),
    )
    const before = await api.auth.store.findUserByEmail('acceptance@example.com')
    expect(before?.registrationLegalAcceptance).toEqual({ ...TRUSTED_LEGAL, acceptedAt })

    expect(
      await api.auth.store.recordRegistrationLegalAcceptance(before!.id, {
        termsVersion: 'terms-2.0',
        privacyPolicyVersion: 'privacy-2.0',
        acceptedAt: new Date(clock.getTime() + 30_000).toISOString(),
      }),
    ).toBe(true)

    clock = new Date(clock.getTime() + 61_000)
    const corrected = await call(
      'POST',
      '/auth/phone-registration/register',
      registrationBody('acceptance@example.com', '+79991234574'),
    )
    expect(corrected.status).toBe(201)

    const stored = await api.auth.store.findUserByEmail('acceptance@example.com')
    expect(stored?.phone).toBe('+79991234574')
    expect(stored?.registrationLegalAcceptance).toEqual({ ...TRUSTED_LEGAL, acceptedAt })
  })

  it('does not reveal a pending account when recovery password is wrong', async () => {
    await call(
      'POST',
      '/auth/phone-registration/register',
      registrationBody('pending-private@example.com', '+79991234568'),
    )

    const correction = await call<ApiErrorDto>(
      'POST',
      '/auth/phone-registration/register',
      registrationBody('pending-private@example.com', '+79991234569', 'wrong password!!'),
    )
    expect(correction.status).toBe(400)
    expect(correction.body.error.code).toBe('REGISTRATION_FAILED')
    expect(correction.text).not.toContain('INVALID_CREDENTIALS')
  })

  it('keeps resend enumeration-safe even when the Gateway delivery call fails', async () => {
    await call(
      'POST',
      '/auth/phone-registration/register',
      registrationBody('resend-phone@example.com', '+79991234570'),
    )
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
