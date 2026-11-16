import { randomUUID } from 'node:crypto'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { AuthError, type AuthService } from '@aera/auth'
import type { QuickAccessStore } from '@aera/db'
import type { Hono } from 'hono'
import { bearer, clientLabel, HttpError, jsonObject, type Env } from './http'
import type { QuickAccessService } from './quick-access'
import { RateLimiter } from './rate-limit'
import { quickDeviceHash } from './quick-device'

const CHALLENGE_TTL_MS = 5 * 60_000
const FRESH_AUTH_MS = 5 * 60_000
const MAX_PASSKEYS_PER_ACCOUNT = 12
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1024}$/

const fail = (status: 400 | 403 | 409 | 429, code = 'PASSKEY_VERIFICATION_FAILED') =>
  new HttpError(status, code, 'errors.invalidBody')

/** WebAuthn origin is a server constant, NEVER caller-supplied (anti-phishing). */
export function passkeyRelyingParty(env: NodeJS.ProcessEnv = process.env) {
  const expectedOrigin = env['AERA_PASSKEY_ORIGIN']?.trim() || 'https://aera-platform.ru'
  const url = new URL(expectedOrigin)
  if (
    url.origin !== expectedOrigin || url.username || url.password ||
    url.pathname !== '/' || url.search || url.hash ||
    (url.protocol !== 'https:' && url.hostname !== 'localhost')
  ) throw new Error('AERA_PASSKEY_ORIGIN must be a secure, origin-only URL')
  if (env['NODE_ENV'] === 'production' && expectedOrigin !== 'https://aera-platform.ru')
    throw new Error('Production passkeys must use the canonical AERA origin')
  return { expectedOrigin, rpID: url.hostname, rpName: 'AERA' }
}

type PasskeyRoutes = {
  auth: AuthService
  store: QuickAccessStore
  quick: QuickAccessService
  now?: () => Date
  origin?: string
  onLogin?: (event: { userId: string; email: string; displayName: string; context: ReturnType<typeof clientLabel>; at: Date }) => void
}

function boundedChallengeId(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw fail(400)
  return value
}

function registrationCredential(value: unknown): RegistrationResponseJSON {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail(400)
  const credential = value as { id?: unknown; type?: unknown; response?: unknown }
  if (typeof credential.id !== 'string' || !CREDENTIAL_ID.test(credential.id) ||
      credential.type !== 'public-key' || !credential.response || typeof credential.response !== 'object') throw fail(400)
  return value as RegistrationResponseJSON
}

function authenticationCredential(value: unknown): AuthenticationResponseJSON {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail(400)
  const credential = value as { id?: unknown; type?: unknown; response?: unknown }
  if (typeof credential.id !== 'string' || !CREDENTIAL_ID.test(credential.id) ||
      credential.type !== 'public-key' || !credential.response || typeof credential.response !== 'object') throw fail(400)
  return value as AuthenticationResponseJSON
}

/**
 * Dedicated, authenticated WebAuthn ceremonies. Every challenge is persisted and atomically
 * consumed; browser-controlled origin, userHandle, credential ID and session are verified.
 * Signatures/attestation are verified by SimpleWebAuthn, not custom cryptography.
 */
export function registerPasskeyRoutes(app: Hono<Env>, deps: PasskeyRoutes): void {
  const { auth, store, quick } = deps
  const now = deps.now ?? (() => new Date())
  const rp = passkeyRelyingParty(deps.origin ? { NODE_ENV: 'test', AERA_PASSKEY_ORIGIN: deps.origin } : process.env)
  // Limit unauthenticated database challenge writes. Spoofed forwarded headers cannot
  // bypass the coarse process-global budget.
  const publicChallengeLimiter = new RateLimiter(now, 25, 5 * 60_000)
  const globalChallengeLimiter = new RateLimiter(now, 600, 5 * 60_000)
  function allowChallenge(c: { req: { header: (name: string) => string | undefined } }) {
    const ip = c.req.header('cf-connecting-ip') ?? c.req.header('x-real-ip') ?? 'unknown'
    if (!globalChallengeLimiter.allow('all') || !publicChallengeLimiter.allow(ip))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
  }


  async function fullSession(authorization: string | undefined, requireFresh = false) {
    const { userId, sessionId } = await auth.resolveAccess(bearer(authorization))
    const session = await auth.store.getSession(sessionId)
    if (!session || session.revokedAt || session.userId !== userId) throw new AuthError('UNAUTHENTICATED')
    if (requireFresh && now().getTime() - Date.parse(session.createdAt) > FRESH_AUTH_MS)
      throw fail(403, 'FRESH_LOGIN_REQUIRED')
    return { userId, sessionId, session }
  }

  function issueExpires() { return new Date(now().getTime() + CHALLENGE_TTL_MS).toISOString() }

  // Public, discoverable-credential ceremony. No user enumeration by email.
  app.post('/auth/passkeys/authentication/options', async c => {
    allowChallenge(c)
    const body = await jsonObject(c)
    const unlock = body['mode'] === 'unlock'
    if (body['mode'] !== undefined && body['mode'] !== 'unlock' && body['mode'] !== 'login') throw fail(400)
    let userId: string | null = null
    let sessionId: string | null = null
    let allowCredentials: Array<{ id: string; transports: AuthenticatorTransportFuture[] }> | undefined
    if (unlock) {
      const identified = await auth.resolveAccess(bearer(c.req.header('authorization')), { allowQuickAccessLocked: true })
      const session = await auth.store.getSession(identified.sessionId)
      const presented = quickDeviceHash(c.req.header('x-aera-device-proof'))
      if (!session || session.revokedAt || session.client !== 'website' ||
          !presented || presented !== session.deviceId) throw fail(403)
      const device = await store.device(session.userId, presented)
      if (!device || device.revokedAt || device.failedAttempts >= 5) throw fail(403, 'PIN_REAUTH_REQUIRED')
      userId = identified.userId
      sessionId = identified.sessionId
      const keys = await store.passkeys(userId)
      if (!keys.length) throw fail(403, 'PASSKEY_NOT_CONFIGURED')
      allowCredentials = keys.map(key => ({
        id: key.id,
        transports: key.transports as AuthenticatorTransportFuture[],
      }))
    }
    const options = await generateAuthenticationOptions({
      rpID: rp.rpID,
      userVerification: 'required',
      ...(allowCredentials ? { allowCredentials } : {}),
      timeout: CHALLENGE_TTL_MS,
    })
    const challengeId = randomUUID()
    await store.putChallenge({
      id: challengeId, challenge: options.challenge, kind: 'authentication',
      userId, sessionId, createdAt: now().toISOString(), expiresAt: issueExpires(), consumedAt: null,
    })
    return c.json({ challengeId, options })
  })

  app.post('/auth/passkeys/authentication/verify', async c => {
    const body = await jsonObject(c)
    const challengeId = boundedChallengeId(body['challengeId'])
    const response = authenticationCredential(body['response'])
    const challenge = await store.claimChallenge(challengeId, 'authentication', now().toISOString())
    if (!challenge) throw fail(400)
    const passkey = await store.passkey(response.id)
    if (!passkey || (challenge.userId && passkey.userId !== challenge.userId)) throw fail(400)
    const user = await auth.store.getUser(passkey.userId)
    if (!user || user.disabledAt || !user.emailVerifiedAt) throw fail(400)
    const handle = response.response.userHandle
    if (handle && handle !== Buffer.from(passkey.userId, 'utf8').toString('base64url')) throw fail(400)
    let verified
    try {
      verified = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: rp.expectedOrigin,
        expectedRPID: rp.rpID,
        requireUserVerification: true,
        credential: {
          id: passkey.id,
          publicKey: new Uint8Array(Buffer.from(passkey.publicKey, 'base64url')),
          counter: passkey.counter,
          transports: passkey.transports as AuthenticatorTransportFuture[],
        },
      })
    } catch { throw fail(400) }
    if (!verified.verified) throw fail(400)
    if (!await store.advancePasskeyCounter(
      passkey.id, passkey.counter, verified.authenticationInfo.newCounter, now().toISOString(),
    )) throw fail(400)

    if (challenge.sessionId) {
      const identified = await auth.resolveAccess(bearer(c.req.header('authorization')), { allowQuickAccessLocked: true })
      if (identified.sessionId !== challenge.sessionId || identified.userId !== passkey.userId) throw fail(403)
      await quick.unlockWithVerifiedPasskey(auth, c.req.header('authorization'), c.req.header('x-aera-device-proof'), passkey.userId)
      return c.json({ unlocked: true })
    }

    const context = clientLabel(c)
    const session = await auth.issueSession(user.id, context)
    deps.onLogin?.({ userId: user.id, email: user.email, displayName: user.displayName, context, at: now() })
    return c.json({
      accessToken: session.accessToken,
      accessExpiresAt: session.accessExpiresAt,
      refreshToken: session.refreshToken,
      refreshExpiresAt: session.refreshExpiresAt,
      user: { id: user.id, email: user.email, displayName: user.displayName },
    })
  })

  app.get('/auth/passkeys', async c => {
    const { userId } = await fullSession(c.req.header('authorization'))
    const keys = await store.passkeys(userId)
    return c.json({ passkeys: keys.map(key => ({
      id: key.id, name: key.name, createdAt: key.createdAt, lastUsedAt: key.lastUsedAt,
    })) })
  })

  app.post('/auth/passkeys/registration/options', async c => {
    allowChallenge(c)
    const { userId, sessionId } = await fullSession(c.req.header('authorization'), true)
    const user = await auth.store.getUser(userId)
    if (!user || user.disabledAt || !user.emailVerifiedAt) throw fail(403)
    const keys = await store.passkeys(userId)
    if (keys.length >= MAX_PASSKEYS_PER_ACCOUNT) throw fail(409, 'PASSKEY_LIMIT_REACHED')
    const options = await generateRegistrationOptions({
      rpName: rp.rpName,
      rpID: rp.rpID,
      userID: new Uint8Array(Buffer.from(userId, 'utf8')),
      userName: user.email,
      userDisplayName: user.displayName || user.email,
      attestationType: 'none',
      supportedAlgorithmIDs: [-7, -257],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: keys.map(key => ({
        id: key.id, transports: key.transports as AuthenticatorTransportFuture[],
      })),
      timeout: CHALLENGE_TTL_MS,
    })
    const challengeId = randomUUID()
    await store.putChallenge({
      id: challengeId, challenge: options.challenge, kind: 'registration',
      userId, sessionId, createdAt: now().toISOString(), expiresAt: issueExpires(), consumedAt: null,
    })
    return c.json({ challengeId, options })
  })

  app.post('/auth/passkeys/registration/verify', async c => {
    const body = await jsonObject(c)
    const challengeId = boundedChallengeId(body['challengeId'])
    const response = registrationCredential(body['response'])
    const { userId, sessionId } = await fullSession(c.req.header('authorization'), true)
    const challenge = await store.claimChallenge(challengeId, 'registration', now().toISOString())
    if (!challenge || challenge.userId !== userId || challenge.sessionId !== sessionId) throw fail(400)
    let verified
    try {
      verified = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: rp.expectedOrigin,
        expectedRPID: rp.rpID,
        requireUserVerification: true,
        requireUserPresence: true,
        supportedAlgorithmIDs: [-7, -257],
      })
    } catch { throw fail(400) }
    if (!verified.verified || !verified.registrationInfo) throw fail(400)
    const credential = verified.registrationInfo.credential
    if (credential.id !== response.id) throw fail(400)
    const inserted = await store.createPasskey({
      id: credential.id,
      userId,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter,
      transports: (credential.transports ?? []) as string[],
      name: typeof body['name'] === 'string' && body['name'].trim()
        ? body['name'].trim().slice(0, 80) : 'Ключ доступа',
      createdAt: now().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    })
    if (!inserted) throw fail(409, 'PASSKEY_EXISTS')
    return c.json({ registered: true, id: credential.id })
  })

  app.delete('/auth/passkeys/:credentialId', async c => {
    const { userId } = await fullSession(c.req.header('authorization'), true)
    const credentialId = c.req.param('credentialId')
    if (!CREDENTIAL_ID.test(credentialId)) throw fail(400)
    if (!await store.revokePasskey(userId, credentialId, now().toISOString()))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.json({ revoked: true })
  })
}
