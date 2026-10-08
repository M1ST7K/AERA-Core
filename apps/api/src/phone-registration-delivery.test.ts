import type { PhoneVerificationProvider, PhoneVerificationResult } from '@aera/auth'
import type { ApiErrorDto } from '@aera/contracts'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const KEY = Buffer.alloc(32, 12).toString('base64')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: KEY,
  corsOrigins: ['https://aera.example.com'],
  auth: { provider: 'password', registrationOpen: true },
  registrationLegalVersions: {
    termsVersion: 'terms-1.0',
    privacyPolicyVersion: 'privacy-1.0',
  },
  restEgress: { allowlist: [] },
}

let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
let sendAttempts = 0
let activeRequestId = ''

const provider: PhoneVerificationProvider = {
  async sendVerification() {
    sendAttempts += 1
    if (sendAttempts === 1) throw new Error('simulated initial Gateway outage')
    activeRequestId = `req_${sendAttempts}`
    return { requestId: activeRequestId }
  },
  async checkVerification({ requestId, code }): Promise<PhoneVerificationResult> {
    return requestId === activeRequestId && code === '123456' ? 'valid' : 'invalid'
  },
}

async function call<T>(method: string, path: string, body: unknown) {
  const response = await api.app.request(`/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-aera-client': 'delivery-test' },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as T }
}

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    scrypt: FAST,
    database: pg,
    phoneVerificationProvider: provider,
  })
}, 60_000)

afterAll(async () => pg.close())

describe('phone registration delivery recovery', () => {
  it('keeps legal acceptance when initial Gateway delivery fails, then allows resend and verify', async () => {
    const email = 'delivery-recovery@example.com'
    const registration = await call<ApiErrorDto>('POST', '/auth/phone-registration/register', {
      email,
      phone: '+79991234580',
      password: 'long enough password',
      displayName: 'Delivery Recovery',
      legalAccepted: true,
      termsVersion: 'terms-1.0',
      privacyPolicyVersion: 'privacy-1.0',
    })

    expect(registration.status).toBe(502)
    expect(registration.body.error.code).toBe('PHONE_DELIVERY_FAILED')

    const pending = await api.auth.store.findUserByEmail(email)
    expect(pending?.registrationLegalAcceptance).toEqual({
      termsVersion: 'terms-1.0',
      privacyPolicyVersion: 'privacy-1.0',
      acceptedAt: expect.any(String),
    })

    const resend = await call<{ accepted: boolean }>('POST', '/auth/phone-registration/resend', {
      email,
    })
    expect(resend.status).toBe(202)
    expect(resend.body).toEqual({ accepted: true })
    expect(sendAttempts).toBe(2)

    const verified = await call<{ verified: boolean; email: string }>(
      'POST',
      '/auth/phone-registration/verify',
      { email, code: '123456' },
    )
    expect(verified.status).toBe(200)
    expect(verified.body).toEqual({ verified: true, email })
  })
})
