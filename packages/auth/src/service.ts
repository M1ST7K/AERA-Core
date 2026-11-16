import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { DEFAULT_SCRYPT, hashPassword, verifyPassword, type ScryptParams } from './password'
import {
  AuthError,
  type AuthSessionContext,
  type AuthStore,
  type AuthUser,
  type RegistrationLegalConsentInput,
  type SecondFactor,
  type StoredLegalConsent,
  type StoredSession,
} from './types'

type IdentityRegistrationInput = {
  email: string
  password: string
  displayName: string
  legalConsent?: (RegistrationLegalConsentInput & { client: string }) | undefined
}

/**
 * Identity adapter boundary. The session lifecycle below never depends on how a person proved
 * who they are; a hosted identity provider (OIDC via the system browser) implements this same
 * interface and hands the verified user to `AuthService.issueSession`.
 */
export interface IdentityProvider {
  readonly kind: string
  register(input: IdentityRegistrationInput): Promise<AuthUser>
  authenticate(input: { email: string; password: string }): Promise<AuthUser | null>
}

export type VerificationEmail = {
  email: string
  displayName: string
  /** Opaque server token. The mailer renders only its six-digit suffix as the user-facing code. */
  token: string
  expiresAt: string
}

/** Transport boundary: production uses Resend/SMTP, tests/local composition may inject a sender. */
export interface VerificationMailer {
  sendVerification(input: VerificationEmail): Promise<void>
}

export const PASSWORD_MIN_LENGTH = 10
export const PASSWORD_MAX_LENGTH = 256
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/
const VERIFICATION_CODE_PATTERN = /^\d{6}$/
const VERIFICATION_TOKEN_PATTERN = /^aev_[a-f0-9]{16}_(\d{6})$/

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

/** Whether a normalized address can register an account; invites use the same rule. */
export function isAccountEmail(email: string): boolean {
  return EMAIL_PATTERN.test(email) && email.length <= 254
}

/** First-party email + password identity, stored as memory-hard scrypt hashes. */
export class PasswordIdentityProvider implements IdentityProvider {
  readonly kind = 'password'
  private dummyHash: Promise<string> | undefined

  constructor(
    private readonly store: AuthStore,
    private readonly options: { now?: () => Date; scrypt?: ScryptParams } = {},
  ) {}

  async register(input: IdentityRegistrationInput): Promise<AuthUser> {
    const email = normalizeEmail(input.email)
    if (!isAccountEmail(email)) throw new AuthError('INVALID_EMAIL')
    if (input.password.length < PASSWORD_MIN_LENGTH || input.password.length > PASSWORD_MAX_LENGTH)
      throw new AuthError('WEAK_PASSWORD')
    const displayName = input.displayName.trim()
    if (displayName.length < 1 || displayName.length > 120)
      throw new AuthError('INVALID_DISPLAY_NAME')
    const user: AuthUser = {
      id: `usr_${randomUUID()}`,
      email,
      displayName,
      createdAt: (this.options.now?.() ?? new Date()).toISOString(),
      emailVerifiedAt: null,
      disabledAt: null,
    }
    const legalConsent: StoredLegalConsent | undefined = input.legalConsent
      ? {
          id: `lgl_${randomUUID()}`,
          userId: user.id,
          emailHash: hashToken(email),
          termsVersion: input.legalConsent.termsVersion,
          privacyVersion: input.legalConsent.privacyVersion,
          personalDataConsentVersion: input.legalConsent.personalDataConsentVersion,
          marketingAccepted: input.legalConsent.marketingAccepted,
          marketingConsentVersion: input.legalConsent.marketingConsentVersion,
          effectiveDate: input.legalConsent.effectiveDate,
          source: input.legalConsent.source,
          client: input.legalConsent.client.slice(0, 64),
          acceptedAt: user.createdAt,
        }
      : undefined
    await this.store.createPasswordUser(
      user,
      await hashPassword(input.password, this.scrypt()),
      legalConsent,
    )
    return user
  }

  async authenticate(input: { email: string; password: string }): Promise<AuthUser | null> {
    if (input.password.length > PASSWORD_MAX_LENGTH) return null
    const user = await this.store.findUserByEmail(normalizeEmail(input.email))
    const stored = user ? await this.store.getPasswordHash(user.id) : undefined
    // Unknown accounts still pay for one hash so response time does not reveal them.
    const valid = await verifyPassword(input.password, stored ?? (await this.dummy()))
    // Disabled accounts deliberately look like bad credentials to unauthenticated callers.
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
  /** Hard ceiling on a session's life regardless of refreshes. */
  absoluteTtlMs?: number
  emailVerificationTtlMs?: number
  emailVerificationResendMinMs?: number
  /**
   * Production composition always supplies this. Omitting it is a compatibility escape hatch for
   * isolated legacy tests: registration is immediately verified in the store instead of sending.
   */
  verificationMailer?: VerificationMailer
  registrationOpen: boolean
  /** Authenticator-app codes for accounts that turned two-factor sign-in on. */
  secondFactor?: SecondFactor
  /** Optional website-only guard; must fail closed when enabled in production. */
  quickAccessGuard?: {
    assert(session: StoredSession, at: string): Promise<void>
    onPasswordLogin?(userId: string, sessionId: string, at: string): Promise<void>
  }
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
export const DEFAULT_EMAIL_VERIFICATION_TTL_MS = 10 * MINUTE
export const DEFAULT_EMAIL_VERIFICATION_RESEND_MIN_MS = MINUTE

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

const newToken = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`

function verificationToken(email: string, createdAt: string, code: string): string {
  const fingerprint = hashToken(`${normalizeEmail(email)}:${createdAt}`).slice(0, 16)
  return `aev_${fingerprint}_${code}`
}

export function verificationCodeFromToken(token: string): string | undefined {
  return VERIFICATION_TOKEN_PATTERN.exec(token)?.[1]
}

function newVerificationToken(email: string, createdAt: string): string {
  const code = randomInt(0, 1_000_000).toString().padStart(6, '0')
  return verificationToken(email, createdAt, code)
}

type NormalizedSessionContext = Required<AuthSessionContext>

function cleanMetadata(value: string | undefined, max: number): string {
  return [...(value ?? '')]
    .filter((character) => {
      const code = character.charCodeAt(0)
      return code >= 32 && code !== 127
    })
    .join('')
    .trim()
    .slice(0, max)
}

function sessionContext(input: string | AuthSessionContext): NormalizedSessionContext {
  const client = cleanMetadata(typeof input === 'string' ? input : input.client, 64) || 'unknown'
  if (typeof input === 'string') {
    return { client, deviceId: `dev_${randomUUID()}`, userAgent: client }
  }
  return {
    client,
    deviceId: cleanMetadata(input.deviceId, 160) || `dev_${randomUUID()}`,
    userAgent: cleanMetadata(input.userAgent, 512) || client,
  }
}

/**
 * Vendor-neutral session lifecycle: short-lived opaque access tokens, rotating refresh tokens
 * with replay detection, immediate server-side revocation. Tokens carry no claims and never
 * any provider secret; workspace membership is resolved per request from the tenant store.
 */
export class AuthService {
  private readonly now: () => Date
  private readonly accessTtlMs: number
  private readonly refreshTtlMs: number
  private readonly absoluteTtlMs: number
  private readonly emailVerificationTtlMs: number
  private readonly emailVerificationResendMinMs: number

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
  }

  get registrationOpen(): boolean {
    return this.options.registrationOpen
  }

  async register(
    input: {
      email: string
      password: string
      displayName: string
      legalConsent?: RegistrationLegalConsentInput | undefined
    },
    context: string | AuthSessionContext,
  ): Promise<{ user: AuthUser; session: IssuedSession }> {
    if (!this.options.registrationOpen) throw new AuthError('REGISTRATION_CLOSED')
    const ctx = sessionContext(context)
    const user = await this.identity.register({
      email: input.email,
      password: input.password,
      displayName: input.displayName,
      legalConsent: input.legalConsent ? { ...input.legalConsent, client: ctx.client } : undefined,
    })
    // Registration credentials are pending-only. They must exist BEFORE a verification
    // message can be consumed, so even an immediate email callback cannot create an
    // access token after the atomic verify-and-revoke transaction has committed.
    // Legacy demo without mail transport still auto-verifies its synthetic principal.
    const pending = this.options.verificationMailer
      ? await this.createSession(user.id, ctx)
      : null
    try {
      await this.sendVerification(user, false)
    } catch (error) {
      if (pending) await this.store.revokeSession(pending.sessionId, this.now().toISOString(), 'verification_delivery_failed')
      throw error
    }
    return { user, session: pending ?? await this.createSession(user.id, ctx) }
  }

  async resendVerification(email: string): Promise<void> {
    const user = await this.store.findUserByEmail(normalizeEmail(email))
    // Deliberately indistinguishable for unknown/already-verified addresses.
    if (!user || user.disabledAt || user.emailVerifiedAt) return
    await this.sendVerification(user, true)
  }

  /** Legacy opaque-token verification kept so links issued before the six-digit code rollout still work. */
  async verifyEmail(token: string): Promise<AuthUser> {
    if (!token || token.length > 512) throw new AuthError('INVALID_VERIFICATION_TOKEN')
    const user = await this.store.consumeEmailVerificationChallenge(
      hashToken(token),
      this.now().toISOString(),
    )
    if (!user) throw new AuthError('INVALID_VERIFICATION_TOKEN')
    return user
  }

  /** Verifies a six-digit code without revealing whether the supplied email exists. */
  async verifyEmailCode(email: string, code: string): Promise<AuthUser> {
    const normalized = normalizeEmail(email)
    if (normalized.length > 254 || !VERIFICATION_CODE_PATTERN.test(code))
      throw new AuthError('INVALID_VERIFICATION_TOKEN')
    const user = await this.store.findUserByEmail(normalized)
    if (!user || user.disabledAt || user.emailVerifiedAt)
      throw new AuthError('INVALID_VERIFICATION_TOKEN')
    const challenge = await this.store.getEmailVerificationChallenge(user.id)
    if (!challenge) throw new AuthError('INVALID_VERIFICATION_TOKEN')
    return this.verifyEmail(verificationToken(normalized, challenge.createdAt, code))
  }

  async login(
    input: { email: string; password: string; code?: string },
    context: string | AuthSessionContext,
  ): Promise<{ user: AuthUser; session: IssuedSession }> {
    const user = await this.identity.authenticate({ email: input.email, password: input.password })
    if (!user) throw new AuthError('INVALID_CREDENTIALS')
    if (!user.emailVerifiedAt) throw new AuthError('EMAIL_NOT_VERIFIED')
    // The second factor is asked only after the password is right, so it reveals nothing to a
    // guesser; every password sign-in path (website, API, Telegram link) goes through here.
    if (this.options.secondFactor && (await this.options.secondFactor.isRequired(user.id))) {
      if (!input.code) throw new AuthError('TWO_FACTOR_REQUIRED')
      if (!(await this.options.secondFactor.verify(user.id, input.code)))
        throw new AuthError('INVALID_TWO_FACTOR_CODE')
    }
    const session = await this.issueSession(user.id, context)
    await this.options.quickAccessGuard?.onPasswordLogin?.(user.id, session.sessionId, this.now().toISOString())
    return { user, session }
  }

  async issueSession(userId: string, context: string | AuthSessionContext): Promise<IssuedSession> {
    const user = await this.store.getUser(userId)
    // Missing users are allowed only for internal synthetic/demo principals, matching the legacy
    // contract. Real password users always have a row, and an existing unverified row is blocked.
    if (user?.disabledAt) throw new AuthError('ACCOUNT_DISABLED')
    if (user && !user.emailVerifiedAt) throw new AuthError('EMAIL_NOT_VERIFIED')
    return this.createSession(userId, sessionContext(context))
  }

  private async createSession(
    userId: string,
    context: NormalizedSessionContext,
  ): Promise<IssuedSession> {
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
      client: context.client,
      deviceId: context.deviceId,
      userAgent: context.userAgent,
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

  private async sendVerification(user: AuthUser, respectCooldown: boolean): Promise<void> {
    const at = this.now()
    if (respectCooldown) {
      const current = await this.store.getEmailVerificationChallenge(user.id)
      if (
        current &&
        at.getTime() - Date.parse(current.createdAt) < this.emailVerificationResendMinMs
      )
        return
    }

    const createdAt = at.toISOString()
    const token = newVerificationToken(user.email, createdAt)
    const tokenHash = hashToken(token)
    const expiresAt = new Date(at.getTime() + this.emailVerificationTtlMs).toISOString()
    await this.store.putEmailVerificationChallenge({
      userId: user.id,
      tokenHash,
      createdAt,
      expiresAt,
    })

    // Legacy unit compositions without a mail transport remain deterministic. Deployed
    // production cannot reach this branch because the production server requires email config.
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

  /** True while the account exists and is not disabled (used by long-lived delegated grants). */
  async isUserActive(userId: string): Promise<boolean> {
    const user = await this.store.getUser(userId)
    return Boolean(user && !user.disabledAt)
  }

  async resolveAccess(accessToken: string | undefined, options: { allowQuickAccessLocked?: boolean } = {}): Promise<ResolvedAccess> {
    if (!accessToken) throw new AuthError('UNAUTHENTICATED')
    const session = await this.store.findSessionByAccessHash(hashToken(accessToken))
    if (!session) throw new AuthError('UNAUTHENTICATED')
    const user = await this.store.getUser(session.userId)
    if (user?.disabledAt) throw new AuthError('ACCOUNT_DISABLED')
    if (user && !user.emailVerifiedAt) throw new AuthError('EMAIL_NOT_VERIFIED')
    const at = this.now().toISOString()
    if (session.revokedAt) throw new AuthError('SESSION_REVOKED')
    if (session.refreshExpiresAt <= at) throw new AuthError('SESSION_EXPIRED')
    if (session.accessExpiresAt <= at) throw new AuthError('ACCESS_TOKEN_EXPIRED')
    if (!options.allowQuickAccessLocked) await this.options.quickAccessGuard?.assert(session, at)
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
    if (user && !user.emailVerifiedAt) throw new AuthError('EMAIL_NOT_VERIFIED')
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

  /** Disables an account and invalidates every desktop session immediately. */
  async disableUser(userId: string): Promise<void> {
    if (!(await this.store.disableUser(userId, this.now().toISOString())))
      throw new AuthError('UNAUTHENTICATED')
  }

  /** Revokes the session identified by either token. Unknown tokens are ignored. */
  async logout(tokens: { accessToken?: string; refreshToken?: string }): Promise<void> {
    const at = this.now().toISOString()
    const byAccess = tokens.accessToken
      ? await this.store.findSessionByAccessHash(hashToken(tokens.accessToken))
      : undefined
    const presentedRefresh = tokens.refreshToken ? hashToken(tokens.refreshToken) : undefined
    const byRefresh = presentedRefresh
      ? await this.store.findSessionByRefreshHash(presentedRefresh)
      : undefined
    // Refresh may have rotated both hashes while logout was in flight. A previously
    // valid refresh token still identifies its immediate successor session: revoke it
    // instead of acknowledging logout while leaving the new access token active.
    const byPreviousRefresh = presentedRefresh && !byRefresh
      ? await this.store.findSessionByPreviousRefreshHash(presentedRefresh)
      : undefined
    const live = [byAccess, byRefresh, byPreviousRefresh].filter(
      (session): session is StoredSession => !!session && !session.revokedAt,
    )
    for (const id of new Set(live.map((session) => session.id)))
      await this.store.revokeSession(id, at, 'logout')
  }
}
