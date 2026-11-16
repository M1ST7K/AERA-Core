import { createHmac, timingSafeEqual } from 'node:crypto'
import { AuthError, hashPassword, hashToken, verifyPassword, type AuthService, type StoredSession } from '@aera/auth'
import type { QuickAccessStore } from '@aera/db'
import type { Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { quickDeviceHash } from './quick-device'

const IDLE_LIMIT_MS = 15 * 60_000
const RECENT_AUTH_MS = 5 * 60_000
const PIN_PATTERN = /^\d{4}$/
const weakPin = (pin: string) => /^(\d)\1{3}$/.test(pin) || pin === '1234' || pin === '4321'
function sameDevice(expected: string | null | undefined, presented: string | null): boolean {
  if (!expected || !presented || expected.length !== presented.length) return false
  return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(presented, 'utf8'))
}

export class QuickAccessService {
  private readonly secret: Buffer
  private readonly now: () => Date

  constructor(
    readonly store: QuickAccessStore,
    credentialsKeyBase64: string,
    options: { now?: () => Date; enforce?: boolean } = {},
  ) {
    const key = Buffer.from(credentialsKeyBase64, 'base64')
    if (key.length < 32) throw new Error('Quick access requires at least 256 bits of server key material')
    this.secret = key
    this.now = options.now ?? (() => new Date())
    this.enforce = options.enforce ?? false
  }

  readonly enforce: boolean

  /**
   * A trusted website bearer is NOT portable: every API request proves possession of the
   * independently generated 256-bit HttpOnly device cookie. An access token alone is insufficient.
   * Logout remains available if the device cookie was lost, so users can recover safely.
   */
  async requireRequestProof(
    auth: AuthService,
    authorization: string | undefined,
    proof: string | undefined,
    path: string,
    method: string,
  ): Promise<void> {
    if (!this.enforce || (path === '/v1/auth/logout' && method === 'POST')) return
    const token = bearer(authorization)
    if (!token) return
    const session = await auth.store.findSessionByAccessHash(hashToken(token))
    // Unrecognized/expired tokens still go through the established auth path; do not
    // turn public routes with an optional invalid Authorization header into a new side-channel.
    if (!session || session.client !== 'website' || !session.deviceId?.startsWith('qad_')) return
    if (!sameDevice(session.deviceId, quickDeviceHash(proof)))
      throw new HttpError(403, 'TRUSTED_DEVICE_REQUIRED', 'errors.forbidden')
  }

  private pinSecret(userId: string, deviceHash: string, pin: string): string {
    return createHmac('sha256', this.secret)
      .update('AERA quick-access PIN v1\0')
      .update(userId).update('\0').update(deviceHash).update('\0').update(pin)
      .digest('hex')
  }

  async assert(session: StoredSession, at: string): Promise<void> {
    if (!this.enforce || session.client !== 'website') return
    // A non-trusted/unsupported browser gets only its normal password-backed session.
    // No PIN is ever issued or accepted without the separate high-entropy device proof.
    if (!session.deviceId?.startsWith('qad_')) return
    const device = await this.store.device(session.userId, session.deviceId)
    if (!device || device.revokedAt) throw new AuthError('PIN_SETUP_REQUIRED')
    if (device.failedAttempts >= 5) throw new AuthError('PIN_REAUTH_REQUIRED')
    const state = await this.store.session(session.id)
    if (state && (state.userId !== session.userId || state.deviceHash !== session.deviceId))
      throw new AuthError('PIN_LOCKED')
    if (state?.lockedAt || this.elapsed(state?.activeAt ?? session.createdAt, at) >= IDLE_LIMIT_MS)
      throw new AuthError('PIN_LOCKED')
  }

  private elapsed(start: string, end: string): number {
    return Math.max(0, Date.parse(end) - Date.parse(start))
  }

  /** Only a full password+TOTP login (not a refresh) restores PIN after five failed guesses. */
  async onPasswordLogin(userId: string, sessionId: string, at: string): Promise<void> {
    const session = await this.authSession?.(sessionId)
    if (session?.client !== 'website' || !session.deviceId?.startsWith('qad_')) return
    await this.store.recordPasswordLogin(session.id, userId, session.deviceId, at)
    const device = await this.store.device(userId, session.deviceId)
    if (device && !device.revokedAt) await this.store.clearPinAttempts(userId, session.deviceId, at)
  }

  /** Bound to AuthService after constructing the shared session authority. */
  authSession?: (sessionId: string) => Promise<StoredSession | undefined>

  private async identity(auth: AuthService, authorization: string | undefined) {
    const resolved = await auth.resolveAccess(bearer(authorization), { allowQuickAccessLocked: true })
    const session = await auth.store.getSession(resolved.sessionId)
    if (!session || session.revokedAt || session.userId !== resolved.userId)
      throw new AuthError('UNAUTHENTICATED')
    return session
  }

  async status(auth: AuthService, authorization: string | undefined, proof: string | undefined) {
    const session = await this.identity(auth, authorization)
    const deviceHash = quickDeviceHash(proof)
    const linked = session.client === 'website' && sameDevice(session.deviceId, deviceHash)
    const device = linked && deviceHash ? await this.store.device(session.userId, deviceHash) : undefined
    const active = !!device && !device.revokedAt
    const lock = active ? await this.store.session(session.id) : undefined
    const passkeys = linked ? await this.store.passkeys(session.userId) : []
    const locked = active && (
      !!lock?.lockedAt ||
      this.elapsed(lock?.activeAt ?? session.createdAt, this.now().toISOString()) >= IDLE_LIMIT_MS
    )
    return {
      guest: !linked,
      pinRequired: linked && !active,
      pinEnrolled: active,
      locked,
      reauthenticationRequired: !!device && !device.revokedAt && device.failedAttempts >= 5,
      remainingAttempts: device && !device.revokedAt ? Math.max(0, 5 - device.failedAttempts) : null,
      passkeys: passkeys.map(key => ({ id: key.id, name: key.name, createdAt: key.createdAt, lastUsedAt: key.lastUsedAt })),
    }
  }

  private assertLinked(session: StoredSession, proof: string | undefined): string {
    const hash = quickDeviceHash(proof)
    if (session.client !== 'website' || !sameDevice(session.deviceId, hash) || !hash)
      throw new HttpError(403, 'TRUSTED_DEVICE_REQUIRED', 'errors.forbidden')
    return hash
  }

  private async current(auth: AuthService, authorization: string | undefined, proof: string | undefined) {
    const session = await this.identity(auth, authorization)
    return { session, deviceHash: this.assertLinked(session, proof) }
  }

  async enroll(auth: AuthService, authorization: string | undefined, proof: string | undefined, pin: string): Promise<void> {
    if (!PIN_PATTERN.test(pin)) throw new HttpError(400, 'INVALID_PIN', 'errors.invalidBody')
    if (weakPin(pin)) throw new HttpError(400, 'WEAK_PIN', 'errors.invalidBody')
    const { session, deviceHash } = await this.current(auth, authorization, proof)
    // A stolen long-lived refresh token cannot silently re-enroll a device.
    if (this.elapsed(session.createdAt, this.now().toISOString()) > RECENT_AUTH_MS)
      throw new HttpError(403, 'FRESH_LOGIN_REQUIRED', 'errors.forbidden')
    const device = await this.store.device(session.userId, deviceHash)
    const sessionEvidence = await this.store.session(session.id)
    const at = this.now().toISOString()
    // Password reauthentication is recorded in the database for this exact session. A recent
    // passkey or refresh-issued bearer may create the *first* PIN, but cannot rotate one.
    const passwordVerified = Boolean(sessionEvidence?.passwordVerifiedAt &&
      this.elapsed(sessionEvidence.passwordVerifiedAt, at) <= RECENT_AUTH_MS)
    if (device && !passwordVerified)
      throw new HttpError(403, 'FRESH_PASSWORD_REQUIRED', 'errors.forbidden')
    const hash = await hashPassword(this.pinSecret(session.userId, deviceHash, pin))
    if (!await this.store.saveDevice(session.userId, deviceHash, hash, at, passwordVerified))
      throw new HttpError(409, 'PIN_ALREADY_ENROLLED', 'errors.invalidBody')
    await this.store.unlockSession(session.id, session.userId, deviceHash, at)
  }

  async unlock(auth: AuthService, authorization: string | undefined, proof: string | undefined, pin: string) {
    if (!PIN_PATTERN.test(pin)) throw new HttpError(400, 'INVALID_PIN', 'errors.invalidBody')
    const { session, deviceHash } = await this.current(auth, authorization, proof)
    const at = this.now().toISOString()
    const claim = await this.store.claimPinAttempt(session.userId, deviceHash, at)
    if (!claim) throw new AuthError('PIN_REAUTH_REQUIRED')
    if (!await verifyPassword(this.pinSecret(session.userId, deviceHash, pin), claim.pinHash)) {
      if (claim.failedAttempts >= 5) throw new AuthError('PIN_REAUTH_REQUIRED')
      throw new HttpError(401, 'INVALID_PIN', 'errors.invalidBody')
    }
    await this.store.clearPinAttempts(session.userId, deviceHash, at)
    await this.store.unlockSession(session.id, session.userId, deviceHash, at)
  }

  /** A verified WebAuthn assertion unlocks only the original user and device. */
  async unlockWithVerifiedPasskey(
    auth: AuthService,
    authorization: string | undefined,
    proof: string | undefined,
    userId: string,
  ) {
    const { session, deviceHash } = await this.current(auth, authorization, proof)
    if (session.userId !== userId) throw new AuthError('UNAUTHENTICATED')
    const device = await this.store.device(userId, deviceHash)
    if (!device || device.revokedAt) throw new AuthError('PIN_SETUP_REQUIRED')
    if (device.failedAttempts >= 5) throw new AuthError('PIN_REAUTH_REQUIRED')
    await this.store.unlockSession(session.id, userId, deviceHash, this.now().toISOString())
  }

  async lock(auth: AuthService, authorization: string | undefined, proof: string | undefined) {
    const { session, deviceHash } = await this.current(auth, authorization, proof)
    const device = await this.store.device(session.userId, deviceHash)
    if (!device || device.revokedAt) return
    await this.store.lockSession(session.id, session.userId, deviceHash, this.now().toISOString())
  }

  async heartbeat(auth: AuthService, authorization: string | undefined, proof: string | undefined) {
    // The guard runs first; locked sessions MUST NOT become unlocked by a heartbeat.
    await auth.resolveAccess(bearer(authorization))
    const { session, deviceHash } = await this.current(auth, authorization, proof)
    const device = await this.store.device(session.userId, deviceHash)
    if (!device || device.revokedAt) throw new AuthError('PIN_SETUP_REQUIRED')
    if (!await this.store.touchSession(session.id, session.userId, deviceHash, this.now().toISOString()))
      throw new AuthError('PIN_LOCKED')
  }
}

export function registerQuickAccessPinRoutes(
  app: Hono<Env>,
  options: { auth: AuthService; quick: QuickAccessService },
): void {
  const { auth, quick } = options
  const proof = (header: string | undefined) => header
  app.get('/auth/quick/status', async c => c.json(await quick.status(auth, c.req.header('authorization'), proof(c.req.header('x-aera-device-proof')))))
  app.post('/auth/quick/enroll', async c => {
    const data = await jsonObject(c)
    if (typeof data['pin'] !== 'string') throw new HttpError(400, 'INVALID_PIN', 'errors.invalidBody')
    await quick.enroll(auth, c.req.header('authorization'), proof(c.req.header('x-aera-device-proof')), data['pin'])
    return c.json({ enrolled: true })
  })
  app.post('/auth/quick/unlock', async c => {
    const data = await jsonObject(c)
    if (typeof data['pin'] !== 'string') throw new HttpError(400, 'INVALID_PIN', 'errors.invalidBody')
    await quick.unlock(auth, c.req.header('authorization'), proof(c.req.header('x-aera-device-proof')), data['pin'])
    return c.json({ unlocked: true })
  })
  app.post('/auth/quick/lock', async c => {
    await quick.lock(auth, c.req.header('authorization'), proof(c.req.header('x-aera-device-proof')))
    return c.json({ locked: true })
  })
  app.post('/auth/quick/heartbeat', async c => {
    await quick.heartbeat(auth, c.req.header('authorization'), proof(c.req.header('x-aera-device-proof')))
    return c.json({ active: true })
  })
}
