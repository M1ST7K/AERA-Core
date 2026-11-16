import { AuthService, PasswordIdentityProvider } from '@aera/auth'
import { createPgliteDb, DrizzleAuthStore, DrizzleQuickAccessStore } from '@aera/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { passkeyRelyingParty, registerPasskeyRoutes } from './passkeys'
import { Hono } from 'hono'
import { HttpError, type Env } from './http'
import { QuickAccessService } from './quick-access'
import { quickDeviceHash } from './quick-device'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const KEY = Buffer.alloc(32, 27).toString('base64')
const PROOF = Buffer.alloc(32, 17).toString('base64url')
const OTHER_PROOF = Buffer.alloc(32, 18).toString('base64url')

describe('trusted device quick access, persisted Postgres semantics', () => {
  let pg: Awaited<ReturnType<typeof createPgliteDb>>
  let database: DrizzleQuickAccessStore
  let auth: AuthService
  let quick: QuickAccessService
  let clock = new Date('2026-11-16T10:00:00.000Z')
  const now = () => clock
  let userId: string
  let access: string
  let refresh: string
  let sessionId: string
  const header = () => 'Bearer ' + access

  beforeAll(async () => {
    pg = await createPgliteDb()
    const authStore = new DrizzleAuthStore(pg.db)
    database = new DrizzleQuickAccessStore(pg.db)
    quick = new QuickAccessService(database, KEY, { now, enforce: true })
    quick.authSession = id => authStore.getSession(id)
    auth = new AuthService(
      new PasswordIdentityProvider(authStore, { now, scrypt: FAST }),
      authStore,
      { now, registrationOpen: true, quickAccessGuard: quick },
    )
    const user = await auth.register({
      email: 'pin-test@example.test', password: 'long secure password',
      displayName: 'PIN Test',
    }, 'website')
    userId = user.user.id
    const signed = await auth.login(
      { email: 'pin-test@example.test', password: 'long secure password' },
      { client: 'website', deviceId: quickDeviceHash(PROOF)!, userAgent: 'test' },
    )
    access = signed.session.accessToken
    refresh = signed.session.refreshToken
    sessionId = signed.session.sessionId
  }, 60_000)
  afterAll(async () => { if (pg) await pg.close() })

  it('uses nonfingerprinting high-entropy trusted-device cookie', async () => {
    expect(quickDeviceHash(PROOF)).toMatch(/^qad_[0-9a-f]{64}$/)
    expect(quickDeviceHash('1234')).toBeNull()
    expect(quickDeviceHash(OTHER_PROOF)).not.toBe(quickDeviceHash(PROOF))
    await expect(auth.resolveAccess(access)).rejects.toMatchObject({ code: 'PIN_SETUP_REQUIRED' })
    expect(await quick.status(auth, header(), PROOF)).toMatchObject({
      guest: false, pinRequired: true, pinEnrolled: false,
    })
    expect(await quick.status(auth, header(), undefined)).toMatchObject({
      guest: true, passkeys: [],
    })
  })

  it('rejects a stolen website bearer when the HttpOnly trusted-device cookie is missing or forged', async () => {
    await expect(quick.requireRequestProof(auth, header(), undefined, '/v1/me', 'GET'))
      .rejects.toMatchObject({ code: 'TRUSTED_DEVICE_REQUIRED' })
    await expect(quick.requireRequestProof(auth, header(), OTHER_PROOF, '/v1/me', 'GET'))
      .rejects.toMatchObject({ code: 'TRUSTED_DEVICE_REQUIRED' })
    await expect(quick.requireRequestProof(auth, header(), PROOF, '/v1/me', 'GET'))
      .resolves.toBeUndefined()
    // Logout must remain possible when the original browser secret is lost.
    await expect(quick.requireRequestProof(auth, header(), undefined, '/v1/auth/logout', 'POST'))
      .resolves.toBeUndefined()
  })

  it('requires full login to enroll and never stores raw or unpeppered PIN', async () => {
    await expect(quick.enroll(auth, header(), OTHER_PROOF, '5829')).rejects.toMatchObject({
      code: 'TRUSTED_DEVICE_REQUIRED',
    })
    await expect(quick.enroll(auth, header(), PROOF, '582')).rejects.toMatchObject({
      code: 'INVALID_PIN',
    })
    for (const weak of ['0000', '1234', '4321'])
      await expect(quick.enroll(auth, header(), PROOF, weak)).rejects.toMatchObject({ code: 'WEAK_PIN' })
    await quick.enroll(auth, header(), PROOF, '5829')
    const stored = await database.device(userId, quickDeviceHash(PROOF)!)
    expect(stored?.pinHash).toMatch(/^scrypt\$/)
    expect(stored?.pinHash).not.toContain('5829')
    await expect(auth.resolveAccess(access)).resolves.toMatchObject({ userId, sessionId })
  })

  it('never allows a heartbeat to clear an explicit cross-tab lock', async () => {
    await quick.lock(auth, header(), PROOF)
    const locked = await database.session(sessionId)
    expect(locked?.lockedAt).toBeTruthy()
    expect(await database.touchSession(sessionId, userId, quickDeviceHash(PROOF)!, clock.toISOString())).toBe(false)
    await expect(quick.heartbeat(auth, header(), PROOF)).rejects.toMatchObject({ code: 'PIN_LOCKED' })
    await expect(auth.resolveAccess(access)).rejects.toMatchObject({ code: 'PIN_LOCKED' })
    await quick.unlock(auth, header(), PROOF, '5829')
    expect((await database.session(sessionId))?.lockedAt).toBeNull()
    await expect(auth.resolveAccess(access)).resolves.toMatchObject({ userId })
  })

  it('refresh rotation cannot bypass a 15-minute server idle lock', async () => {
    clock = new Date(clock.getTime() + 16 * 60_000)
    const rotated = await auth.refresh(refresh)
    access = rotated.accessToken
    refresh = rotated.refreshToken
    await expect(auth.resolveAccess(access)).rejects.toMatchObject({ code: 'PIN_LOCKED' })
    await expect(quick.heartbeat(auth, header(), PROOF)).rejects.toMatchObject({ code: 'PIN_LOCKED' })
    await quick.unlock(auth, header(), PROOF, '5829')
    await expect(auth.resolveAccess(access)).resolves.toMatchObject({ userId })
  })

  it('limits guesses to five across requests and requires a fresh full login', async () => {
    await quick.lock(auth, header(), PROOF)
    for (let i = 0; i < 4; i++)
      await expect(quick.unlock(auth, header(), PROOF, '9999')).rejects.toMatchObject({ code: 'INVALID_PIN' })
    await expect(quick.unlock(auth, header(), PROOF, '9999')).rejects.toMatchObject({ code: 'PIN_REAUTH_REQUIRED' })
    await expect(quick.unlock(auth, header(), PROOF, '5829')).rejects.toMatchObject({ code: 'PIN_REAUTH_REQUIRED' })
    await expect(auth.resolveAccess(access)).rejects.toMatchObject({ code: 'PIN_REAUTH_REQUIRED' })
    const signed = await auth.login(
      { email: 'pin-test@example.test', password: 'long secure password' },
      { client: 'website', deviceId: quickDeviceHash(PROOF)!, userAgent: 'test' },
    )
    access = signed.session.accessToken
    refresh = signed.session.refreshToken
    sessionId = signed.session.sessionId
    expect((await database.device(userId, quickDeviceHash(PROOF)!))?.failedAttempts).toBe(0)
  })

  it('consumes WebAuthn challenges once and CAS guards credential counter', async () => {
    const at = clock.toISOString()
    const id = 'ac9f7dc1-c6c7-4dd1-83d9-21f0119c149c'
    await database.putChallenge({
      id, challenge: 'test-challenge-value', kind: 'authentication',
      userId: null, sessionId: null, createdAt: at,
      expiresAt: new Date(clock.getTime() + 300_000).toISOString(), consumedAt: null,
    })
    expect(await database.claimChallenge(id, 'authentication', at)).toMatchObject({ challenge: 'test-challenge-value' })
    expect(await database.claimChallenge(id, 'authentication', at)).toBeUndefined()
    const credentialId = Buffer.alloc(32, 12).toString('base64url')
    const added = await database.createPasskey({
      id: credentialId, userId, publicKey: Buffer.alloc(40, 5).toString('base64url'),
      counter: 0, transports: [], name: 'iPhone',
      createdAt: at, lastUsedAt: null, revokedAt: null,
    })
    expect(added).toBe(true)
    expect(await database.advancePasskeyCounter(credentialId, 0, 1, at)).toBe(true)
    expect(await database.advancePasskeyCounter(credentialId, 0, 2, at)).toBe(false)
    expect(await database.revokePasskey(userId, credentialId, at)).toBe(true)
    expect(await database.passkey(credentialId)).toBeUndefined()
  })

  it('rejects forged WebAuthn attestation and consumed challenge replay over HTTP', async () => {
    const app = new Hono<Env>().basePath('/v1')
    registerPasskeyRoutes(app, { auth, quick, store: database, now, origin: 'https://aera-platform.ru' })
    app.onError((err, c) => c.json(
      { error: { code: err instanceof HttpError ? err.code : 'INTERNAL' } },
      err instanceof HttpError ? err.status : 500,
    ))
    const options = await app.request('/v1/auth/passkeys/registration/options', {
      method: 'POST',
      headers: { authorization: header(), 'content-type': 'application/json' },
      body: '{}',
    })
    expect(options.status).toBe(200)
    const data = await options.json() as { challengeId: string; options: { challenge: string } }
    expect(data.challengeId).toMatch(/^[0-9a-f-]{36}$/)
    expect(data.options.challenge.length).toBeGreaterThan(20)
    const forged = {
      challengeId: data.challengeId,
      response: {
        id: Buffer.alloc(32, 5).toString('base64url'),
        type: 'public-key',
        response: { clientDataJSON: 'aW52YWxpZA', attestationObject: 'aW52YWxpZA' },
      },
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await app.request('/v1/auth/passkeys/registration/verify', {
        method: 'POST',
        headers: { authorization: header(), 'content-type': 'application/json' },
        body: JSON.stringify(forged),
      })
      expect(result.status).toBe(400)
      expect((await result.json() as { error: { code: string } }).error.code).toBe('PASSKEY_VERIFICATION_FAILED')
    }
    expect(await database.claimChallenge(data.challengeId, 'registration', now().toISOString())).toBeUndefined()
  })

  it('rejects spoofed relying-party domains and insecure origins', () => {
    expect(passkeyRelyingParty({ NODE_ENV: 'test', AERA_PASSKEY_ORIGIN: 'https://aera-platform.ru' })).toMatchObject({
      rpID: 'aera-platform.ru', expectedOrigin: 'https://aera-platform.ru',
    })
    expect(() => passkeyRelyingParty({ NODE_ENV: 'production', AERA_PASSKEY_ORIGIN: 'https://evil.example' })).toThrow()
    expect(() => passkeyRelyingParty({ NODE_ENV: 'test', AERA_PASSKEY_ORIGIN: 'http://evil.example' })).toThrow()
  })
})
