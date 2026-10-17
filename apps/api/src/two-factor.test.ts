import { createPgliteDb, userTwoFactor, type PgliteDb } from '@aera/db'
import type { AuthSessionDto } from '@aera/contracts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'
import { base32Decode, totp } from './two-factor'

const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: Buffer.alloc(32, 7).toString('base64'),
  corsOrigins: [],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}
const EMAIL = 'twofa@example.com'
const PASSWORD = 'long enough password'
let clock = new Date('2026-10-17T12:00:00.000Z')
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>

const request = async (
  path: string,
  init: { method?: string; token?: string; body?: unknown } = {},
) => {
  const response = await api.app.request(`/v1${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-aera-client': 'website',
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}
const login = (code?: string) =>
  request('/auth/login', {
    method: 'POST',
    body: { email: EMAIL, password: PASSWORD, ...(code ? { code } : {}) },
  })
const codeAt = (secret: string, offsetSteps = 0) =>
  totp(base32Decode(secret), Math.floor(clock.getTime() / 30_000) + offsetSteps)
const tick = () => {
  clock = new Date(clock.getTime() + 30_000)
}
/** Moves past the sign-in rate-limit window (10 attempts / 15 min per email). */
const nextWindow = () => {
  clock = new Date(clock.getTime() + 16 * 60_000)
}

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    database: pg,
    scrypt: { N: 2 ** 10, r: 8, p: 1 },
    now: () => clock,
  })
  await request('/auth/register', {
    method: 'POST',
    body: { email: EMAIL, password: PASSWORD, displayName: 'Two Factor' },
  })
})

afterAll(async () => {
  await pg.close()
})

describe('two-factor sign-in', () => {
  it('matches the RFC 6238 reference vector', () => {
    expect(totp(Buffer.from('12345678901234567890'), 1)).toBe('287082')
    expect(totp(Buffer.from('12345678901234567890'), Math.floor(1111111109 / 30))).toBe('081804')
  })

  it('enrols with an authenticator code, then asks for a code at every password sign-in', async () => {
    let token = ((await login()).body as AuthSessionDto).accessToken
    expect((await request('/me/two-factor', { token })).body).toEqual({
      enabled: false,
      recoveryCodesLeft: 0,
    })

    const setup = await request('/me/two-factor/setup', { method: 'POST', token })
    expect(setup.status).toBe(200)
    const secret = setup.body.secret as string
    expect(secret).toMatch(/^[A-Z2-7]{32}$/)
    expect(setup.body.otpauthUrl).toContain('otpauth://totp/AERA%3Atwofa%40example.com?secret=')
    const [stored] = await pg.db.select().from(userTwoFactor)
    expect(JSON.stringify(stored)).not.toContain(secret)

    // Until enrolment is confirmed, sign-in does not ask for a code.
    expect((await login()).status).toBe(200)
    const wrong = await request('/me/two-factor/enable', {
      method: 'POST',
      token,
      body: { code: '000000' },
    })
    expect(wrong.status).toBe(400)
    const enabled = await request('/me/two-factor/enable', {
      method: 'POST',
      token,
      body: { code: codeAt(secret) },
    })
    expect(enabled.status).toBe(200)
    const recoveryCodes = enabled.body.recoveryCodes as string[]
    expect(recoveryCodes).toHaveLength(10)
    expect(new Set(recoveryCodes).size).toBe(10)
    expect((await request('/me/two-factor/setup', { method: 'POST', token })).status).toBe(409)

    const required = await login()
    expect(required.status).toBe(401)
    expect(required.body.error.code).toBe('TWO_FACTOR_REQUIRED')
    const badCode = await login('123456')
    expect(badCode.body.error.code).toBe('INVALID_TWO_FACTOR_CODE')
    const badPassword = await request('/auth/login', {
      method: 'POST',
      body: { email: EMAIL, password: 'wrong password!!' },
    })
    // A wrong password never reveals that the account uses two-factor sign-in.
    expect(badPassword.body.error.code).toBe('INVALID_CREDENTIALS')

    nextWindow()
    const code = codeAt(secret)
    const signedIn = await login(code)
    expect(signedIn.status).toBe(200)
    token = (signedIn.body as AuthSessionDto).accessToken
    // The same code cannot be replayed.
    expect((await login(code)).body.error.code).toBe('INVALID_TWO_FACTOR_CODE')

    // A recovery code works exactly once.
    expect((await login(recoveryCodes[0]!.toUpperCase())).status).toBe(200)
    expect((await login(recoveryCodes[0])).body.error.code).toBe('INVALID_TWO_FACTOR_CODE')
    expect((await request('/me/two-factor', { token })).body).toEqual({
      enabled: true,
      recoveryCodesLeft: 9,
    })

    tick()
    const fresh = await request('/me/two-factor/recovery-codes', {
      method: 'POST',
      token,
      body: { code: codeAt(secret) },
    })
    expect(fresh.body.recoveryCodes).toHaveLength(10)
    expect((await login(recoveryCodes[1])).body.error.code).toBe('INVALID_TWO_FACTOR_CODE')

    nextWindow()
    tick()
    token = ((await login(codeAt(secret))).body as AuthSessionDto).accessToken
    tick()
    expect(
      (await request('/me/two-factor/disable', { method: 'POST', token, body: { code: '111111' } }))
        .status,
    ).toBe(400)
    const disabled = await request('/me/two-factor/disable', {
      method: 'POST',
      token,
      body: { code: codeAt(secret) },
    })
    expect(disabled.body).toEqual({ enabled: false })
    expect((await login()).status).toBe(200)
  })

  it('requires a session for every two-factor route', async () => {
    for (const path of ['/me/two-factor', '/me/two-factor/setup']) {
      const response = await request(path, { method: path.endsWith('setup') ? 'POST' : 'GET' })
      expect(response.status).toBe(401)
    }
  })
})
