import { createPgliteDb } from '@aera/db'
import { expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const PROOF = Buffer.alloc(32, 55).toString('base64url')
const WRONG = Buffer.alloc(32, 56).toString('base64url')
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: Buffer.alloc(32, 19).toString('base64'),
  corsOrigins: [],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}

it('Core protects every Website bearer route with device proof, without affecting Desktop', async () => {
  const original = process.env['AERA_QUICK_ACCESS_ENFORCED']
  process.env['AERA_QUICK_ACCESS_ENFORCED'] = 'true'
  const pg = await createPgliteDb()
  try {
    const production = await bootstrapProductionApi(CONFIG, {
      now: () => new Date('2026-11-16T10:00:00.000Z'), scrypt: FAST, database: pg,
    })
    async function call(
      method: string, path: string, token?: string, proof?: string,
      body?: Record<string, unknown>, client = 'website',
    ) {
      const result = await production.app.request('/v1' + path, {
        method,
        headers: {
          'x-aera-client': client,
          ...(token ? { authorization: 'Bearer ' + token } : {}),
          ...(proof ? { 'x-aera-device-proof': proof } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      const json = await result.json().catch(() => null) as {
        accessToken?: string; refreshToken?: string; error?: { code: string }
      } | null
      return { status: result.status, json }
    }
    const credentials = { email: 'proof-integration@example.test', password: 'long secure password' }
    expect((await call('POST', '/auth/register', undefined, undefined, {
      ...credentials, displayName: 'Proof Test',
    })).status).toBe(201)
    const login = await call('POST', '/auth/login', undefined, PROOF, credentials)
    expect(login.status).toBe(200)
    const token = login.json?.accessToken
    if (!token) throw new Error('Login did not return a token')
    expect((await call('GET', '/me', token, PROOF)).status).toBe(423)
    expect((await call('POST', '/auth/quick/enroll', token, PROOF, { pin: '5928' })).status).toBe(200)
    expect((await call('GET', '/me', token, PROOF)).status).toBe(200)
    const stolen = await call('GET', '/me', token)
    expect(stolen.status).toBe(403)
    expect(stolen.json?.error?.code).toBe('TRUSTED_DEVICE_REQUIRED')
    expect((await call('GET', '/me', token, WRONG)).status).toBe(403)
    expect((await call('POST', '/auth/quick/lock', token, PROOF)).status).toBe(200)
    expect((await call('GET', '/me', token, PROOF)).status).toBe(423)
    expect((await call('POST', '/auth/quick/heartbeat', token, PROOF)).status).toBe(423)
    expect((await call('POST', '/auth/quick/unlock', token, PROOF, { pin: '5928' })).status).toBe(200)
    expect((await call('GET', '/me', token, PROOF)).status).toBe(200)
    const desktop = await call('POST', '/auth/login', undefined, undefined, credentials, 'desktop/test')
    expect(desktop.status).toBe(200)
    expect((await call('GET', '/me', desktop.json?.accessToken, undefined, undefined, 'desktop/test')).status).toBe(200)
    expect([200, 204]).toContain((await call('POST', '/auth/logout', token, undefined, {
      refreshToken: login.json?.refreshToken,
    })).status)
  } finally {
    await pg.close()
    if (original === undefined) delete process.env['AERA_QUICK_ACCESS_ENFORCED']
    else process.env['AERA_QUICK_ACCESS_ENFORCED'] = original
  }
}, 120_000)
