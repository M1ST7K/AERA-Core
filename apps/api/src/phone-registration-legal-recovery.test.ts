import type { PhoneVerificationProvider } from '@aera/auth'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'

const TRUSTED_LEGAL = {
  termsVersion: 'terms-1.0',
  privacyPolicyVersion: 'privacy-1.0',
} as const

const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: Buffer.alloc(32, 13).toString('base64'),
  corsOrigins: ['https://aera.example.com'],
  auth: { provider: 'password', registrationOpen: true },
  registrationLegalVersions: TRUSTED_LEGAL,
  restEgress: { allowlist: [] },
}

let sequence = 0
const provider: PhoneVerificationProvider = {
  async sendVerification() {
    return { requestId: `req_${++sequence}` }
  },
  async checkVerification() {
    return 'invalid'
  },
}

let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>

async function register(body: Record<string, unknown>) {
  const response = await api.app.request('/v1/auth/phone-registration/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-aera-client': 'legal-recovery-test' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    database: pg,
    phoneVerificationProvider: provider,
    scrypt: { N: 2 ** 10, r: 8, p: 1 },
  })
}, 60_000)

afterAll(async () => pg.close())

describe('registration legal acceptance during pending-phone recovery', () => {
  it('requires consent once, then corrects the phone without creating a new acceptance event', async () => {
    const email = 'legal-recovery@example.com'
    const first = await register({
      email,
      phone: '+79991234601',
      password: 'long enough password',
      displayName: 'Legal Recovery',
      legalAccepted: true,
      ...TRUSTED_LEGAL,
    })
    expect(first.status).toBe(201)

    const before = await api.auth.store.findUserByEmail(email)
    expect(before?.registrationLegalAcceptance).toEqual({
      ...TRUSTED_LEGAL,
      acceptedAt: expect.any(String),
    })

    const correction = await register({
      email,
      phone: '+79991234602',
      password: 'long enough password',
      displayName: 'Legal Recovery',
    })
    expect(correction.status).toBe(201)

    const after = await api.auth.store.findUserByEmail(email)
    expect(after?.phone).toBe('+79991234602')
    expect(after?.registrationLegalAcceptance).toEqual(before?.registrationLegalAcceptance)
  })
})
