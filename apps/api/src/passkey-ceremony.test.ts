import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { AuthService, PasswordIdentityProvider } from '@aera/auth'
import { createPgliteDb, DrizzleAuthStore, DrizzleQuickAccessStore } from '@aera/db'
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { HttpError, type Env } from './http'
import { registerPasskeyRoutes } from './passkeys'
import { QuickAccessService } from './quick-access'
import { quickDeviceHash } from './quick-device'

const ORIGIN = 'https://aera-platform.ru'
const RP_ID = 'aera-platform.ru'
const KEY = Buffer.alloc(32, 87).toString('base64')
const PROOF = randomBytes(32).toString('base64url')
const fast = { N: 2 ** 10, r: 8, p: 1 }
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest()
const b64 = (data: Buffer) => data.toString('base64url')
const cborText = (value: string) => {
  const data = Buffer.from(value, 'utf8')
  if (data.length >= 24) throw new Error('Test CBOR string overflow')
  return Buffer.concat([Buffer.from([0x60 + data.length]), data])
}
const cborBytes = (data: Buffer) => {
  if (data.length >= 256) throw new Error('Test CBOR binary overflow')
  return Buffer.concat([Buffer.from([data.length < 24 ? 0x40 + data.length : 0x58, ...(data.length < 24 ? [] : [data.length])]), data])
}
const clientJson = (type: string, challenge: string, origin: string) =>
  Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8')

/** Synthetic, genuine ES256 platform authenticator; no mocking signature verification. */
function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string')
    throw new Error('P256 JWK missing coordinates')
  const id = b64(randomBytes(32))
  const publicCose = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from([0x22, 0x58, 0x20]),
    Buffer.from(jwk.y, 'base64url'),
  ])
  function register(challenge: string) {
    const rawId = Buffer.from(id, 'base64url')
    const length = Buffer.alloc(2)
    length.writeUInt16BE(rawId.length)
    const authenticatorData = Buffer.concat([
      hash(RP_ID), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16),
      length, rawId, publicCose,
    ])
    const attestationObject = Buffer.concat([
      Buffer.from([0xa3]), cborText('fmt'), cborText('none'),
      cborText('attStmt'), Buffer.from([0xa0]),
      cborText('authData'), cborBytes(authenticatorData),
    ])
    return {
      id, rawId: id, type: 'public-key', authenticatorAttachment: 'platform',
      response: {
        clientDataJSON: b64(clientJson('webauthn.create', challenge, ORIGIN)),
        attestationObject: b64(attestationObject), transports: ['internal'],
      },
      clientExtensionResults: {},
    }
  }
  function authenticate(challenge: string, userId: string, options: {
    origin?: string; rpId?: string; uv?: boolean; counter?: number
  } = {}) {
    const client = clientJson('webauthn.get', challenge, options.origin ?? ORIGIN)
    const counter = Buffer.alloc(4)
    counter.writeUInt32BE(options.counter ?? 1)
    const authenticatorData = Buffer.concat([
      hash(options.rpId ?? RP_ID), Buffer.from([options.uv === false ? 0x01 : 0x05]), counter,
    ])
    const signed = sign('sha256', Buffer.concat([authenticatorData, hash(client)]), privateKey)
    return {
      id, rawId: id, type: 'public-key', authenticatorAttachment: 'platform',
      response: {
        clientDataJSON: b64(client), authenticatorData: b64(authenticatorData),
        signature: b64(signed), userHandle: b64(Buffer.from(userId, 'utf8')),
      },
      clientExtensionResults: {},
    }
  }
  return { id, register, authenticate }
}

it('accepts real ES256 passkey registration + passwordless login; rejects replay, wrong origin, wrong RP and missing UV', async () => {
  const pg = await createPgliteDb()
  try {
    const store = new DrizzleAuthStore(pg.db)
    const quickStore = new DrizzleQuickAccessStore(pg.db)
    const now = () => new Date('2026-11-16T10:00:00.000Z')
    const quick = new QuickAccessService(quickStore, KEY, { now, enforce: true })
    quick.authSession = id => store.getSession(id)
    const auth = new AuthService(new PasswordIdentityProvider(store, { now, scrypt: fast }), store, {
      now, registrationOpen: true, quickAccessGuard: quick,
    })
    const registered = await auth.register({
      email: 'webauthn-ceremony@example.test', displayName: 'WebAuthn Test',
      password: 'long secure password',
    }, 'website')
    const userId = registered.user.id
    const login = await auth.login({
      email: registered.user.email, password: 'long secure password',
    }, { client: 'website', deviceId: quickDeviceHash(PROOF)! })
    const authorization = 'Bearer ' + login.session.accessToken
    await quick.enroll(auth, authorization, PROOF, '5928')
    const app = new Hono<Env>().basePath('/v1')
    registerPasskeyRoutes(app, { auth, store: quickStore, quick, now, origin: ORIGIN })
    app.onError((err, c) => c.json(
      { code: err instanceof HttpError ? err.code : 'INVALID_AUTHENTICATOR' },
      err instanceof HttpError ? err.status : 400,
    ))
    const post = async (path: string, body: unknown, signedIn = false) => {
      const response = await app.request('/v1/auth/passkeys/' + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aera-client': 'website',
          ...(signedIn ? { authorization } : {}),
          'x-aera-device-proof': PROOF,
        },
        body: JSON.stringify(body),
      })
      return { status: response.status, data: (await response.json()) as { challengeId: string; options: { challenge: string }; user: { id: string }; accessToken: string } }
    }
    const key = authenticator()
    const regOptions = await post('registration/options', {}, true)
    expect(regOptions.status).toBe(200)
    const registeredKey = await post('registration/verify', {
      challengeId: regOptions.data.challengeId,
      response: key.register(regOptions.data.options.challenge as string),
    }, true)
    expect(registeredKey.status).toBe(200)
    expect((await quickStore.passkey(key.id))?.userId).toBe(userId)

    const authenticationOptions = await post('authentication/options', { mode: 'login' })
    expect(authenticationOptions.status).toBe(200)
    const assertion = key.authenticate(authenticationOptions.data.options.challenge as string, userId)
    const loginResult = await post('authentication/verify', {
      challengeId: authenticationOptions.data.challengeId, response: assertion,
    })
    expect(loginResult.status).toBe(200)
    expect(loginResult.data.user?.id).toBe(userId)
    expect(typeof loginResult.data.accessToken).toBe('string')
    expect((await quickStore.passkey(key.id))?.counter).toBe(1)
    const replay = await post('authentication/verify', {
      challengeId: authenticationOptions.data.challengeId, response: assertion,
    })
    expect(replay.status).toBe(400)

    const badOriginOptions = await post('authentication/options', { mode: 'login' })
    expect((await post('authentication/verify', {
      challengeId: badOriginOptions.data.challengeId,
      response: key.authenticate(badOriginOptions.data.options.challenge as string, userId, { origin: 'https://evil.example', counter: 2 }),
    })).status).toBe(400)

    const badRpOptions = await post('authentication/options', { mode: 'login' })
    expect((await post('authentication/verify', {
      challengeId: badRpOptions.data.challengeId,
      response: key.authenticate(badRpOptions.data.options.challenge as string, userId, { rpId: 'evil.example', counter: 2 }),
    })).status).toBe(400)

    const badUvOptions = await post('authentication/options', { mode: 'login' })
    expect((await post('authentication/verify', {
      challengeId: badUvOptions.data.challengeId,
      response: key.authenticate(badUvOptions.data.options.challenge as string, userId, { uv: false, counter: 2 }),
    })).status).toBe(400)
    expect((await quickStore.passkey(key.id))?.counter).toBe(1)
  } finally {
    await pg.close()
  }
}, 90_000)
