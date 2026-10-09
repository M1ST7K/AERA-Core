import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DEFAULT_SCRYPT, hashPassword, verifyPassword, type ScryptParams } from './password'
import { AuthError, type AuthStore, type AuthUser, type StoredSession } from './types'

/**
 * Identity adapter boundary. The session lifecycle below never depends on how a person proved
 * who they are; a hosted identity provider implements this same interface and hands the verified
 * user to `AuthService.issueSession`.
 */
export interface IdentityProvider {
  readonly kind: string
  register(input: {
    email: string
    phone?: string
    password: string
    displayName: string
  }): Promise<AuthUser>
  authenticate(input: { email: string; password: string }): Promise<AuthUser | null>
}

export type VerificationEmail = {
  email: string
  displayName: string
  token: string
  expiresAt: string
}

/** Transport boundary: production uses Resend, tests/local composition may inject their own sender. */
export interface VerificationMailer {
  sendVerification(input: VerificationEmail): Promise<void>
}

export type PhoneVerificationResult = 'valid' | 'invalid' | 'expired' | 'too_many_attempts'

/** Provider-neutral boundary for delivering and validating an OTP against a phone number. */
export interface PhoneVerificationProvider {
  sendVerification(input: {
    phoneNumber: string
    ttlSeconds: number
    codeLength: number
  }): Promise<{ requestId: string }>
  checkVerification(input: { requestId: string; code: string }): Promise<PhoneVerificationResult>
}

export const PASSWORD_MIN_LENGTH = 10
export const PASSWORD_MAX_LENGTH = 256
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/
const PHONE_PATTERN = /^\+[1-9]\d{7,14}$/

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

export function normalizePhone(phone: string): string {
  const trimmed = phone.trim()
  if (!PHONE_PATTERN.test(trimmed)) throw new AuthError('INVALID_PHONE')
  return trimmed
}

/** First-party email + password identity, stored as memory-hard scrypt hashes. */
export class PasswordIdentityProvider implements IdentityProvider {
  readonly kind = 'password'
  private dummyHash: Promise<string> | undefined

  constructor(
    private readonly store: AuthStore,
    private readonly options: { now?: () => Date; scrypt?: ScryptParams } = {},
  ) {}

  async register(input: {
    email: string
    phone?: string
    password: string
    displayName: string
  }): Promise<AuthUser> {
    const email = normalizeEmail(input.email)
    if (!EMAIL_PATTERN.test(email) || email.length > 254) throw new AuthError('INVALID_EMAIL')
    if (input.password.length < PASSWORD_MIN_LENGTH || input.password.length > PASSWORD_MAX_LENGTH)
      throw new AuthError('WEAK_PASSWORD')
    const displayName = input.displayName.trim()
    if (displayName.length < 1 || displayName.length > 120)
      throw new AuthError('INVALID_DISPLAY_NAME')
    const phone = input.phone === undefined ? undefined : normalizePhone(input.phone)
    const user: AuthUser = {
      id: `usr_${randomUUID()}`,
      email,
      ...(phone ? { phone, phoneVerifiedAt: null } : {}),
      displayName,
      createdAt: (this.options.now?.() ?? new Date()).toISOString(),
      emailVerifiedAt: null,
      disabledAt: null,
    }
    await this.store.createPasswordUser(user, await hashPassword(input.password, this.scrypt()))
    return user
  }

  async authenticate(input: { email: string; password: string }): Promise<AuthUser | null> {
    if (input.password.length > PASSWORD_MAX_LENGTH) return null
    const user = await this.store.findUserByEmail(normalizeEmail(input.email))
    const stored = user ? await this.store.getPasswordHash(user.id) : undefined
    const valid = await verifyPassword(input.password, stored ?? (await this.dummy()))
    return user && stored && valid && !user.disabledAt ? user : null
  }

  private scrypt(): ScryptParams {
    return this.options.scrypt ?? DEFAULT_SCRYPT
  }

  private dummy(): Promise<string> {
    this.dummyHash ??= hashPassword(randomUUID(), this.scrypt())
    return this.dummyHash
  }
}

export type AuthServiceOptions = {
  now?: () => Date
  accessTtlMs?: number
  refreshTtlMs?: number
  absoluteTtlMs?: number
  emailVerificationTtlMs?: number
  emailVerificationResendMinMs?: number
  phoneVerificationTtlMs?: number
  phoneVerificationResendMinMs?: number
  phoneVerificationCodeLength?: number
  verificationMailer?: VerificationMailer
  phoneVerificationProvider?: PhoneVerificationProvider
  registrationOpen: boolean
}

export type IssuedSession = {
  sessionId: string
  userId: string
  accessToken: string
  accessExpiresAt: string
  refreshToken: string
  refreshExpiresAt: string
}

export type ResolvedAccess = { userId: string; sessionId: string }

const MINUTE = 60_000
const DAY = 86_400_000

export const DEFAULT_ACCESS_TTL_MS = 15 * MINUTE
export const DEFAULT_REFRESH_TTL_MS = 30 * DAY
export const DEFAULT_ABSOLUTE_TTL_MS = 90 * DAY
export const DEFAULT_EMAIL_VERIFICATION_TTL_MS = DAY
export const DEFAULT_EMAIL_VERIFICATION_RESEND_MIN_MS = MINUTE
export const DEFAULT_PHONE_VERIFICATION_TTL_MS = 5 * MINUTE
export const DEFAULT_PHONE_VERIFICATION_RESEND_MIN_MS = MINUTE
export const DEFAULT_PHONE_VERIFICATION_CODE_LENGTH = 6

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

const newToken = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`
const isVerified = (user: AuthUser): boolean =>
  user.phone ? Boolean(user.phoneVerifiedAt) : Boolean(user.emailVerifiedAt)
const unverifiedCode = (user: AuthUser): 'EMAIL_NOT_VERIFIED' | 'VERIFICATION_REQUIRED' =>
  user.phone ? 'VERIFICATION_REQUIRED' : 'EMAIL_NOT_VERIFIED'

export class AuthService {
  private readonly now: () => Date
  private readonly accessTtlMs: number
  private readonly refreshTtlMs: number
  private readonly absoluteTtlMs: number
  private readonly emailVerificationTtlMs: number
  private readonly emailVerificationResendMinMs: number
  private readonly phoneVerificationTtlMs: number
  private readonly phoneVerificationResendMinMs: number
  private readonly phoneVerificationCodeLength: number

  constructor(
    readonly identity: IdentityProvider,
    readonly store: AuthStore,
    private readonly options: AuthServiceOptions,
  ) {
    this.now = options.now ?? (() => new Date())
    this.accessTtlMs = options.accessTtlMs ?? DEFAULT_ACCESS_TTL_MS
    this.refreshTtlMs = options.refreshTtlMs ?? DEFAULT_REFRESH_TTL_MS
    this.absoluteTtlMs = options.absoluteTtlMs ?? DEFAULT_ABSOLUTE_TTL_MS
    this.emailVerificationTtlMs =
      options.emailVerificationTtlMs ?? DEFAULT_EMAIL_VERIFICATION_TTL_MS
    this.emailVerificationResendMinMs =
      options.emailVerificationResendMinMs ?? DEFAULT_EMAIL_VERIFICATION_RESEND_MIN_MS
    this.phoneVerificationTtlMs =
      options.phoneVerificationTtlMs ?? DEFAULT_PHONE_VERIFICATION_TTL_MS
    this.phoneVerificationResendMinMs =
      options.phoneVerificationResendMinMs ?? DEFAULT_PHONE_VERIFICATION_RESEND_MIN_MS
    this.phoneVerificationCodeLength =
      options.phoneVerificationCodeLength ?? DEFAULT_PHONE_VERIFICATION_CODE_LENGTH
  }

  /** Public legacy/email registration capability consumed by the desktop client. */
  get registrationOpen(): boolean {
    return this.options.registrationOpen && Boolean(this.options.verificationMailer)
  }

  async register(
    input: { email: string; phone?: string; password: string; displayName: string },
    client: string,
  ): Promise<{ user: AuthUser; session: IssuedSession }> {
    if (!this.options.registrationOpen) throw new AuthError('REGISTRATION_CLOSED')
    if (input.phone && !this.options.phoneVerificationProvider)
      throw new AuthError('PHONE_VERIFICATION_UNAVAILABLE')
    if (!input.phone && this.options.phoneVerificationProvider && !this.options.verificationMailer)
      throw new AuthError('INVALID_PHONE')
    const user = await this.identity.register(input)
    if (user.phone && this.options.phoneVerificationProvider)
      await this.sendPhoneVerification(user, false)
    else await this.sendEmailVerification(user, false)
    return { user, session: await this.createSession(user.id, client) }
  }

  /**
   * Website phone registration is resumable: the same unverified account may replace a mistyped
   * number only after proving its password. The previous provider request becomes unusable.
   */
  async registerPhone(
    input: { email: string; phone: string; password: string; displayName: string },
    client: string,
  ): Promise<{ user: AuthUser; session: IssuedSession }> {
    if (!this.options.registrationOpen) throw new AuthError('REGISTRATION_CLOSED')
    if (!this.options.phoneVerificationProvider)
      throw new AuthError('PHONE_VERIFICATION_UNAVAILABLE')

    const email = normalizeEmail(input.email)
    const existing = await this.store.findUserByEmail(email)
    if (!existing) return this.register(input, client)
    if (!existing.phone || existing.phoneVerifiedAt) throw new AuthError('EMAIL_TAKEN')

    const authenticated = await this.identity.authenticate({ email, password: input.password })
    if (!authenticated || authenticated.id !== existing.id)
      throw new AuthError('INVALID_CREDENTIALS')

    const phone = normalizePhone(input.phone)
    if (phone === existing.phone) {
      await this.resendPhoneVerification(email)
      return { user: existing, session: await this.createSession(existing.id, client) }
    }

    const updated = await this.store.replacePendingPhone(existing.id, phone)
    if (!updated) throw new AuthError('EMAIL_TAKEN')
    await this.sendPhoneVerification(updated, false)
    return { user: updated, session: await this.createSession(updated.id, client) }
  }

  async resendVerification(email: string): Promise<void> {
    const user = await this.store.findUserByEmail(normalizeEmail(email))
    if (!user || user.disabledAt || user.emailVerifiedAt || user.phone) return
    await this.sendEmailVerification(user, true)
  }

  async resendPhoneVerification(email: string): Promise<void> {
    const user = await this.store.findUserByEmail(normalizeEmail(email))
    if (!user || user.disabledAt || user.phoneVerifiedAt || !user.phone) return
    if (!this.options.phoneVerificationProvider)
      throw new AuthError('PHONE_VERIFICATION_UNAVAILABLE')
    await this.sendPhoneVerification(user, true)
  }

  async verifyEmail(token: string): Promise<AuthUser> {
    if (!token || token.length > 512) throw new AuthError('INVALID_VERIFICATION_TOKEN')
    const user = await this.store.consumeEmailVerificationChallenge(
      hashToken(token),
      this.now().toISOString(),
    )
    if (!user) throw new AuthError('INVALID_VERIFICATION_TOKEN')
    return user
  }

  async verifyPhone(email: string, code: string): Promise<AuthUser> {
    if (!/^\d{4,8}$/.test(code)) throw new AuthError('INVALID_PHONE_CODE')
    const provider = this.options.phoneVerificationProvider
    if (!provider) throw new AuthError('PHONE_VERIFICATION_UNAVAILABLE')
    const user = await this.store.findUserByEmail(normalizeEmail(email))
    if (!user || user.disabledAt || !user.phone || user.phoneVerifiedAt)
      throw new AuthError('INVALID_PHONE_CODE')
    const challenge = await this.store.getPhoneVerificationChallenge(user.id)
    const now = this.now()
    if (!challenge || challenge.expiresAt <= now.toISOString())
      throw new AuthError('INVALID_PHONE_CODE')
    let status: PhoneVerificationResult
    try {
      status = await provider.checkVerification({ requestId: challenge.requestId, code })
    } catch {
      throw new AuthError('PHONE_VERIFICATION_UNAVAILABLE')
    }
    if (status !== 'valid') throw new AuthError('INVALID_PHONE_CODE')
    const verified = await this.store.consumePhoneVerificationChallenge(
      challenge.requestId,
      now.toISOString(),
    )
    if (!verified) throw new AuthError('INVALID_PHONE_CODE')
    return verified
  }

  async login(
    input: { email: string; password: string },
    client: string,
  ): Promise<{ user: AuthUser; session: IssuedSession }> {
    const user = await this.identity.authenticate(input)
    if (!user) throw new AuthError('INVALID_CREDENTIALS')
    if (!isVerified(user)) throw new AuthError(unverifiedCode(user))
    return { user, session: await this.issueSession(user.id, client) }
  }

  async issueSession(userId: string, client: string): Promise<IssuedSession> {
    const user = await this.store.getUser(userId)
    if (user?.disabledAt) throw new AuthError('ACCOUNT_DISABLED')
    if (user && !isVerified(user)) throw new AuthError(unverifiedCode(user))
    return this.createSession(userId, client)
  }

  private async createSession(userId: string, client: string): Promise<IssuedSession> {
    const at = this.now()
    const accessToken = newToken('aat')
    const refreshToken = newToken('art')
    const session: StoredSession = {
      id: `ses_${randomUUID()}`,
      userId,
      accessHash: hashToken(accessToken),
      accessExpiresAt: new Date(at.getTime() + this.accessTtlMs).toISOString(),
      refreshHash: hashToken(refreshToken),
      previousRefreshHash: null,
      refreshExpiresAt: new Date(
        at.getTime() + Math.min(this.refreshTtlMs, this.absoluteTtlMs),
      ).toISOString(),
      client: client.slice(0, 64),
      createdAt: at.toISOString(),
      lastUsedAt: at.toISOString(),
      revokedAt: null,
      revokedReason: null,
    }
    await this.store.insertSession(session)
    return {
      sessionId: session.id,
      userId,
      accessToken,
      accessExpiresAt: session.accessExpiresAt,
      refreshToken,
      refreshExpiresAt: session.refreshExpiresAt,
    }
  }

  private async sendEmailVerification(user: AuthUser, respectCooldown: boolean): Promise<void> {
    const at = this.now()
    if (respectCooldown) {
      const current = await this.store.getEmailVerificationChallenge(user.id)
      if (
        current &&
        at.getTime() - Date.parse(current.createdAt) < this.emailVerificationResendMinMs
      )
        return
    }
    const token = newToken('aev')
    const tokenHash = hashToken(token)
    const expiresAt = new Date(at.getTime() + this.emailVerificationTtlMs).toISOString()
    await this.store.putEmailVerificationChallenge({
      userId: user.id,
      tokenHash,
      createdAt: at.toISOString(),
      expiresAt,
    })
    if (!this.options.verificationMailer) {
      await this.store.consumeEmailVerificationChallenge(tokenHash, at.toISOString())
      return
    }
    try {
      await this.options.verificationMailer.sendVerification({
        email: user.email,
        displayName: user.displayName,
        token,
        expiresAt,
      })
    } catch {
      throw new AuthError('EMAIL_DELIVERY_FAILED')
    }
  }

  private async sendPhoneVerification(user: AuthUser, respectCooldown: boolean): Promise<void> {
    const provider = this.options.phoneVerificationProvider
    if (!provider || !user.phone) throw new AuthError('INVALID_PHONE')
    const at = this.now()
    if (respectCooldown) {
      const claimed = await this.store.claimPhoneVerificationResend(
        user.id,
        at.toISOString(),
        new Date(at.getTime() - this.phoneVerificationResendMinMs).toISOString(),
      )
      if (!claimed) return
    }
    const expiresAt = new Date(at.getTime() + this.phoneVerificationTtlMs).toISOString()
    try {
      const sent = await provider.sendVerification({
        phoneNumber: user.phone,
        ttlSeconds: Math.max(30, Math.min(3600, Math.floor(this.phoneVerificationTtlMs / 1000))),
        codeLength: this.phoneVerificationCodeLength,
      })
      // Verification can succeed while the provider call is still in flight. In that case the
      // store refuses this late replacement so a verified account cannot regain stale OTP state.
      const stored = await this.store.putPhoneVerificationChallenge({
        userId: user.id,
        requestId: sent.requestId,
        createdAt: at.toISOString(),
        expiresAt,
      })
      if (!stored) return
    } catch {
      throw new AuthError('PHONE_DELIVERY_FAILED')
    }
  }

  async resolveAccess(accessToken: string | undefined): Promise<ResolvedAccess> {
    if (!accessToken) throw new AuthError('UNAUTHENTICATED')
    const session = await this.store.findSessionByAccessHash(hashToken(accessToken))
    if (!session) throw new AuthError('UNAUTHENTICATED')
    const user = await this.store.getUser(session.userId)
    if (user?.disabledAt) throw new AuthError('ACCOUNT_DISABLED')
    if (user && !isVerified(user)) throw new AuthError(unverifiedCode(user))
    const at = this.now().toISOString()
    if (session.revokedAt) throw new AuthError('SESSION_REVOKED')
    if (session.refreshExpiresAt <= at) throw new AuthError('SESSION_EXPIRED')
    if (session.accessExpiresAt <= at) throw new AuthError('ACCESS_TOKEN_EXPIRED')
    return { userId: session.userId, sessionId: session.id }
  }

  async refresh(refreshToken: string | undefined): Promise<IssuedSession> {
    if (!refreshToken) throw new AuthError('UNAUTHENTICATED')
    const presented = hashToken(refreshToken)
    const at = this.now()
    const session = await this.store.findSessionByRefreshHash(presented)
    if (!session) {
      const replayed = await this.store.findSessionByPreviousRefreshHash(presented)
      if (replayed && !replayed.revokedAt) {
        await this.store.revokeSession(replayed.id, at.toISOString(), 'refresh_token_reused')
        throw new AuthError('REFRESH_TOKEN_REUSED')
      }
      throw new AuthError(replayed ? 'SESSION_REVOKED' : 'UNAUTHENTICATED')
    }
    const user = await this.store.getUser(session.userId)
    if (user?.disabledAt) throw new AuthError('ACCOUNT_DISABLED')
    if (user && !isVerified(user)) throw new AuthError(unverifiedCode(user))
    if (session.revokedAt) throw new AuthError('SESSION_REVOKED')
    if (session.refreshExpiresAt <= at.toISOString()) throw new AuthError('SESSION_EXPIRED')

    const accessToken = newToken('aat')
    const nextRefresh = newToken('art')
    const absoluteEnd = Date.parse(session.createdAt) + this.absoluteTtlMs
    const rotation = {
      accessHash: hashToken(accessToken),
      accessExpiresAt: new Date(at.getTime() + this.accessTtlMs).toISOString(),
      refreshHash: hashToken(nextRefresh),
      previousRefreshHash: presented,
      refreshExpiresAt: new Date(
        Math.min(at.getTime() + this.refreshTtlMs, absoluteEnd),
      ).toISOString(),
      lastUsedAt: at.toISOString(),
    }
    if (!(await this.store.rotateSession(session.id, presented, rotation)))
      throw new AuthError('REFRESH_CONFLICT')
    return {
      sessionId: session.id,
      userId: session.userId,
      accessToken,
      accessExpiresAt: rotation.accessExpiresAt,
      refreshToken: nextRefresh,
      refreshExpiresAt: rotation.refreshExpiresAt,
    }
  }

  async disableUser(userId: string): Promise<void> {
    if (!(await this.store.disableUser(userId, this.now().toISOString())))
      throw new AuthError('UNAUTHENTICATED')
  }

  async logout(tokens: { accessToken?: string; refreshToken?: string }): Promise<void> {
    const at = this.now().toISOString()
    const byAccess = tokens.accessToken
      ? await this.store.findSessionByAccessHash(hashToken(tokens.accessToken))
      : undefined
    const byRefresh = tokens.refreshToken
      ? await this.store.findSessionByRefreshHash(hashToken(tokens.refreshToken))
      : undefined
    const live = [byAccess, byRefresh].filter(
      (session): session is StoredSession => !!session && !session.revokedAt,
    )
    for (const id of new Set(live.map((session) => session.id)))
      await this.store.revokeSession(id, at, 'logout')
  }
}
