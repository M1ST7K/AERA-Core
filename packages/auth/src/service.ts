import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { DEFAULT_SCRYPT, hashPassword, verifyPassword, type ScryptParams } from './password'
import {
  AuthError,
  type AuthDeliveryMessage,
  type AuthEmailChangeRecord,
  type AuthRequestContext,
  type AuthStore,
  type AuthTokenRecord,
  type AuthUser,
  type StoredSession,
} from './types'

export type RegistrationInput = {
  email: string
  password: string
  firstName?: string
  lastName?: string
  /** Deprecated compatibility input for existing Desktop clients. */
  displayName?: string
}

/**
 * Identity adapter boundary. Session lifecycle never depends on how the user proved identity.
 * Browser/OIDC/PKCE can replace the password adapter without changing tenant/domain code.
 */
export interface IdentityProvider {
  readonly kind: string
  register(input: RegistrationInput): Promise<AuthUser>
  authenticate(input: { email: string; password: string }): Promise<AuthUser | null>
}

export interface AuthDelivery {
  sendEmailVerification(message: AuthDeliveryMessage): Promise<void>
  sendEmailChange(message: AuthDeliveryMessage): Promise<void>
  sendPasswordReset(message: AuthDeliveryMessage): Promise<void>
}

export const PASSWORD_MIN_LENGTH = 10
export const PASSWORD_MAX_LENGTH = 256
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/

export function isValidEmail(email: string): boolean {
  const normalized = normalizeEmail(email)
  return normalized.length <= 254 && EMAIL_PATTERN.test(normalized)
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function validatePassword(password: string): void {
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH)
    throw new AuthError('WEAK_PASSWORD')
}

function active(user: AuthUser | undefined): user is AuthUser {
  return !!user && user.status === 'ACTIVE' && !user.disabledAt
}

/** First-party email + password identity, stored as memory-hard scrypt hashes. */
export class PasswordIdentityProvider implements IdentityProvider {
  readonly kind = 'password'
  private dummyHash: Promise<string> | undefined

  constructor(
    private readonly store: AuthStore,
    private readonly options: { now?: () => Date; scrypt?: ScryptParams } = {},
  ) {}

  async register(input: RegistrationInput): Promise<AuthUser> {
    const email = normalizeEmail(input.email)
    if (!isValidEmail(email)) throw new AuthError('INVALID_EMAIL')
    validatePassword(input.password)

    const firstName = (input.firstName ?? input.displayName ?? '').trim()
    const lastName = input.lastName?.trim() || null
    if (firstName.length < 1 || firstName.length > 120 || (lastName?.length ?? 0) > 120)
      throw new AuthError('INVALID_DISPLAY_NAME')

    const at = (this.options.now?.() ?? new Date()).toISOString()
    const user: AuthUser = {
      id: `usr_${randomUUID()}`,
      email,
      displayName: [firstName, lastName].filter(Boolean).join(' '),
      firstName,
      lastName,
      emailVerifiedAt: null,
      status: 'ACTIVE',
      platformRole: 'USER',
      createdAt: at,
      updatedAt: at,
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
    return active(user) && stored && valid ? user : null
  }

  hash(password: string): Promise<string> {
    validatePassword(password)
    return hashPassword(password, this.scrypt())
  }

  private scrypt(): ScryptParams {
    return this.options.scrypt ?? DEFAULT_SCRYPT
  }

  private dummy(): Promise<string> {
    this.dummyHash ??= hashPassword(randomUUID(), this.scrypt())
    return this.dummyHash
  }
}

export type AuthSecurityEvent = {
  auditId: string
  userId: string
  type:
    | 'REFRESH_TOKEN_REUSE'
    | 'EMAIL_CHANGED'
    | 'PASSWORD_CHANGED'
    | 'PASSWORD_RESET_COMPLETED'
    | 'USER_BLOCKED'
  at: string
}

export type AuthServiceOptions = {
  now?: () => Date
  accessTtlMs?: number
  refreshTtlMs?: number
  /** Hard ceiling on a session's life regardless of refreshes. */
  absoluteTtlMs?: number
  verificationTtlMs?: number
  passwordResetTtlMs?: number
  /** Dedicated HMAC key for low-entropy identifiers such as email/IP; never reuse the CRM vault key. */
  securityHashKey?: Uint8Array
  registrationOpen: boolean
  delivery?: AuthDelivery
  /** Best-effort post-commit hook; security audit remains durable source evidence. */
  onSecurityEvent?: (event: AuthSecurityEvent) => Promise<void>
}

export type IssuedSession = {
  sessionId: string
  userId: string
  accessToken: string
  accessExpiresAt: string
  refreshToken: string
  refreshExpiresAt: string
}

export type ResolvedAccess = {
  userId: string
  sessionId: string
  emailVerified: boolean
}

export type SessionSummary = {
  id: string
  client: string
  deviceId: string
  userAgent: string
  createdAt: string
  lastUsedAt: string
  expiresAt: string
  revokedAt: string | null
}

export type DeliveryState = 'sent' | 'pending'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 86_400_000

export const DEFAULT_ACCESS_TTL_MS = 15 * MINUTE
export const DEFAULT_REFRESH_TTL_MS = 30 * DAY
export const DEFAULT_ABSOLUTE_TTL_MS = 90 * DAY
export const DEFAULT_VERIFICATION_TTL_MS = 24 * HOUR
export const DEFAULT_PASSWORD_RESET_TTL_MS = HOUR

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

const newToken = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`

function requestContext(
  input: string | AuthRequestContext,
): Required<Omit<AuthRequestContext, 'ipHash'>> & {
  ipHash: string | null
} {
  if (typeof input === 'string') {
    return {
      client: input.slice(0, 64),
      deviceId: `dev_${randomUUID()}`,
      ipHash: null,
      userAgent: input.slice(0, 512),
      requestId: '',
    }
  }
  return {
    client: input.client.slice(0, 64),
    deviceId: (input.deviceId?.trim() || `dev_${randomUUID()}`).slice(0, 160),
    ipHash: input.ipHash ?? null,
    userAgent: (input.userAgent?.trim() || input.client).slice(0, 512),
    requestId: (input.requestId ?? '').slice(0, 128),
  }
}

/**
 * Vendor-neutral identity/session lifecycle. Tokens carry no tenant claims. Membership and
 * entitlements are always resolved server-side per request.
 */
export class AuthService {
  private readonly now: () => Date
  private readonly accessTtlMs: number
  private readonly refreshTtlMs: number
  private readonly absoluteTtlMs: number
  private readonly verificationTtlMs: number
  private readonly passwordResetTtlMs: number
  private readonly securityHashKey: Uint8Array

  constructor(
    readonly identity: IdentityProvider,
    readonly store: AuthStore,
    private readonly options: AuthServiceOptions,
  ) {
    this.now = options.now ?? (() => new Date())
    this.accessTtlMs = options.accessTtlMs ?? DEFAULT_ACCESS_TTL_MS
    this.refreshTtlMs = options.refreshTtlMs ?? DEFAULT_REFRESH_TTL_MS
    this.absoluteTtlMs = options.absoluteTtlMs ?? DEFAULT_ABSOLUTE_TTL_MS
    this.verificationTtlMs = options.verificationTtlMs ?? DEFAULT_VERIFICATION_TTL_MS
    this.passwordResetTtlMs = options.passwordResetTtlMs ?? DEFAULT_PASSWORD_RESET_TTL_MS
    this.securityHashKey = options.securityHashKey ?? randomBytes(32)
  }

  get registrationOpen(): boolean {
    return this.options.registrationOpen && this.options.delivery !== undefined
  }

  get emailDeliveryAvailable(): boolean {
    return this.options.delivery !== undefined
  }

  hashIdentifier(value: string): string {
    return createHmac('sha256', this.securityHashKey).update(value).digest('hex')
  }

  async register(
    input: RegistrationInput,
    context: string | AuthRequestContext,
  ): Promise<{ user: AuthUser; session: IssuedSession; verificationDelivery: DeliveryState }> {
    if (!this.registrationOpen) throw new AuthError('REGISTRATION_CLOSED')
    const ctx = requestContext(context)
    const user = await this.identity.register(input)
    await this.audit(user.id, 'USER_REGISTERED', 'user', user.id, ctx, {})
    const verificationDelivery = await this.issueVerification(user, ctx)
    return { user, session: await this.issueSession(user.id, ctx), verificationDelivery }
  }

  async login(
    input: { email: string; password: string },
    context: string | AuthRequestContext,
  ): Promise<{ user: AuthUser; session: IssuedSession }> {
    const ctx = requestContext(context)
    const user = await this.identity.authenticate(input)
    if (!user) {
      await this.audit(
        'anonymous',
        'USER_LOGIN_FAILED',
        'email_hash',
        this.hashIdentifier(normalizeEmail(input.email)),
        ctx,
        {},
      )
      throw new AuthError('INVALID_CREDENTIALS')
    }
    const session = await this.issueSession(user.id, ctx)
    await this.audit(user.id, 'USER_LOGIN', 'session', session.sessionId, ctx, {})
    return { user, session }
  }

  async issueSession(
    userId: string,
    context: string | AuthRequestContext,
  ): Promise<IssuedSession> {
    const user = await this.store.getUser(userId)
    if (!active(user)) throw new AuthError('ACCOUNT_DISABLED')
    const ctx = requestContext(context)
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
      client: ctx.client,
      deviceId: ctx.deviceId,
      ipHash: ctx.ipHash,
      userAgent: ctx.userAgent,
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

  async resolveAccess(accessToken: string | undefined): Promise<ResolvedAccess> {
    if (!accessToken) throw new AuthError('UNAUTHENTICATED')
    const session = await this.store.findSessionByAccessHash(hashToken(accessToken))
    if (!session) throw new AuthError('UNAUTHENTICATED')
    const user = await this.store.getUser(session.userId)
    if (!active(user)) throw new AuthError('ACCOUNT_DISABLED')
    const at = this.now().toISOString()
    if (session.revokedAt) throw new AuthError('SESSION_REVOKED')
    if (session.refreshExpiresAt <= at) throw new AuthError('SESSION_EXPIRED')
    if (session.accessExpiresAt <= at) throw new AuthError('ACCESS_TOKEN_EXPIRED')
    return {
      userId: session.userId,
      sessionId: session.id,
      emailVerified: user.emailVerifiedAt !== null,
    }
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
        const auditId = await this.audit(
          replayed.userId,
          'REFRESH_TOKEN_REUSE',
          'session',
          replayed.id,
          {
            client: replayed.client,
            deviceId: replayed.deviceId,
            ipHash: replayed.ipHash,
            userAgent: replayed.userAgent,
          },
          {},
        )
        await this.notifySecurity({
          auditId,
          userId: replayed.userId,
          type: 'REFRESH_TOKEN_REUSE',
          at: at.toISOString(),
        })
        throw new AuthError('REFRESH_TOKEN_REUSED')
      }
      throw new AuthError(replayed ? 'SESSION_REVOKED' : 'UNAUTHENTICATED')
    }
    const user = await this.store.getUser(session.userId)
    if (!active(user)) throw new AuthError('ACCOUNT_DISABLED')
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

  async verifyEmail(token: string, context: string | AuthRequestContext): Promise<AuthUser> {
    const ctx = requestContext(context)
    const user = await this.store.verifyEmailWithToken(hashToken(token), this.now().toISOString())
    if (!user) throw new AuthError('EMAIL_VERIFICATION_INVALID')
    await this.audit(user.id, 'EMAIL_VERIFIED', 'user', user.id, ctx, {})
    return user
  }

  async updateProfile(
    userId: string,
    patch: {
      firstName?: string
      lastName?: string | null
      locale?: string
      timezone?: string
    },
    context: string | AuthRequestContext,
  ): Promise<AuthUser> {
    const current = await this.store.getUser(userId)
    if (!active(current)) throw new AuthError('ACCOUNT_DISABLED')

    const firstName = patch.firstName?.trim()
    const lastName = patch.lastName === undefined ? undefined : patch.lastName?.trim() || null
    const locale = patch.locale?.trim()
    const timezone = patch.timezone?.trim()
    if (
      (firstName !== undefined && (firstName.length < 1 || firstName.length > 120)) ||
      (lastName?.length ?? 0) > 120 ||
      (locale !== undefined && (locale.length < 2 || locale.length > 35)) ||
      (timezone !== undefined && (timezone.length < 1 || timezone.length > 64))
    )
      throw new AuthError('INVALID_DISPLAY_NAME')

    const updated = await this.store.updateUserProfile(
      userId,
      {
        ...(firstName !== undefined ? { firstName } : {}),
        ...(lastName !== undefined ? { lastName } : {}),
        ...(locale !== undefined ? { locale } : {}),
        ...(timezone !== undefined ? { timezone } : {}),
      },
      this.now().toISOString(),
    )
    if (!updated) throw new AuthError('ACCOUNT_DISABLED')
    await this.audit(userId, 'PROFILE_UPDATED', 'user', userId, requestContext(context), {
      fields: Object.keys(patch),
    })
    return updated
  }

  async requestEmailChange(
    userId: string,
    email: string,
    context: string | AuthRequestContext,
  ): Promise<DeliveryState> {
    const user = await this.store.getUser(userId)
    if (!active(user)) throw new AuthError('ACCOUNT_DISABLED')
    const nextEmail = normalizeEmail(email)
    if (!isValidEmail(nextEmail)) throw new AuthError('INVALID_EMAIL')
    if (nextEmail === user.email) return 'sent'
    const existing = await this.store.findUserByEmail(nextEmail)
    if (existing && existing.id !== user.id) throw new AuthError('EMAIL_CHANGE_INVALID')

    const at = this.now()
    const token = newToken('aec')
    const record: AuthEmailChangeRecord = {
      id: `emc_${randomUUID()}`,
      userId,
      email: nextEmail,
      tokenHash: hashToken(token),
      createdAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + this.verificationTtlMs).toISOString(),
      usedAt: null,
    }
    await this.store.replaceEmailChange(record, at.toISOString())
    const ctx = requestContext(context)
    await this.audit(userId, 'EMAIL_CHANGE_REQUESTED', 'email_hash', this.hashIdentifier(nextEmail), ctx, {})
    return this.deliver('email-change', { ...user, email: nextEmail }, token, record.expiresAt, ctx)
  }

  async confirmEmailChange(
    token: string,
    context: string | AuthRequestContext,
  ): Promise<AuthUser> {
    const ctx = requestContext(context)
    let user: AuthUser | undefined
    try {
      user = await this.store.confirmEmailChange(hashToken(token), this.now().toISOString())
    } catch (error) {
      if (error instanceof AuthError && error.code === 'EMAIL_TAKEN')
        throw new AuthError('EMAIL_CHANGE_INVALID')
      throw error
    }
    if (!user) throw new AuthError('EMAIL_CHANGE_INVALID')
    const auditId = await this.audit(user.id, 'EMAIL_CHANGED', 'user', user.id, ctx, {
      sessionsRevoked: true,
    })
    await this.notifySecurity({
      auditId,
      userId: user.id,
      type: 'EMAIL_CHANGED',
      at: this.now().toISOString(),
    })
    return user
  }

  async changePassword(
    userId: string,
    currentSessionId: string,
    currentPassword: string,
    newPassword: string,
    context: string | AuthRequestContext,
  ): Promise<void> {
    const user = await this.store.getUser(userId)
    if (!active(user)) throw new AuthError('ACCOUNT_DISABLED')
    if (!(this.identity instanceof PasswordIdentityProvider))
      throw new AuthError('INVALID_CREDENTIALS')
    const authenticated = await this.identity.authenticate({
      email: user.email,
      password: currentPassword,
    })
    if (!authenticated || authenticated.id !== userId) throw new AuthError('INVALID_CREDENTIALS')
    const hash = await this.identity.hash(newPassword)
    const updated = await this.store.changePassword(
      userId,
      hash,
      this.now().toISOString(),
      currentSessionId,
    )
    if (!updated) throw new AuthError('ACCOUNT_DISABLED')
    const auditId = await this.audit(
      userId,
      'PASSWORD_CHANGED',
      'user',
      userId,
      requestContext(context),
      { otherSessionsRevoked: true },
    )
    await this.notifySecurity({
      auditId,
      userId,
      type: 'PASSWORD_CHANGED',
      at: this.now().toISOString(),
    })
  }

  async resendEmailVerification(
    userId: string,
    context: string | AuthRequestContext,
  ): Promise<DeliveryState> {
    const user = await this.store.getUser(userId)
    if (!active(user)) throw new AuthError('ACCOUNT_DISABLED')
    if (user.emailVerifiedAt) return 'sent'
    return this.issueVerification(user, requestContext(context))
  }

  async requestPasswordReset(
    email: string,
    context: string | AuthRequestContext,
  ): Promise<DeliveryState> {
    const ctx = requestContext(context)
    const normalized = normalizeEmail(email)
    const user = await this.store.findUserByEmail(normalized)
    const matched = active(user)

    await this.audit(
      matched ? user.id : 'anonymous',
      'PASSWORD_RESET_REQUESTED',
      matched ? 'user' : 'email_hash',
      matched ? user.id : this.hashIdentifier(normalized),
      ctx,
      {},
    )

    // Public behavior remains identical for unknown accounts and temporarily unavailable delivery.
    if (!this.options.delivery || !matched) return 'pending'

    const at = this.now()
    const token = newToken('apr')
    const record: AuthTokenRecord = {
      id: `rst_${randomUUID()}`,
      userId: user.id,
      tokenHash: hashToken(token),
      createdAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + this.passwordResetTtlMs).toISOString(),
      usedAt: null,
    }
    await this.store.replacePasswordReset(record, at.toISOString())
    return this.deliver('reset', user, token, record.expiresAt, ctx)
  }

  async confirmPasswordReset(
    token: string,
    password: string,
    context: string | AuthRequestContext,
  ): Promise<void> {
    const hash =
      this.identity instanceof PasswordIdentityProvider
        ? await this.identity.hash(password)
        : await hashPassword(password)
    const ctx = requestContext(context)
    const user = await this.store.resetPasswordWithToken(
      hashToken(token),
      hash,
      this.now().toISOString(),
    )
    if (!user) throw new AuthError('PASSWORD_RESET_INVALID')
    const auditId = await this.audit(
      user.id,
      'PASSWORD_RESET_COMPLETED',
      'user',
      user.id,
      ctx,
      { sessionsRevoked: true },
    )
    await this.notifySecurity({
      auditId,
      userId: user.id,
      type: 'PASSWORD_RESET_COMPLETED',
      at: this.now().toISOString(),
    })
  }

  async listSessions(userId: string): Promise<SessionSummary[]> {
    const at = this.now().toISOString()
    return (await this.store.listSessions(userId))
      .filter((session) => !session.revokedAt && session.refreshExpiresAt > at)
      .map((session) => ({
        id: session.id,
        client: session.client,
        deviceId: session.deviceId,
        userAgent: session.userAgent,
        createdAt: session.createdAt,
        lastUsedAt: session.lastUsedAt,
        expiresAt: session.refreshExpiresAt,
        revokedAt: null,
      }))
  }

  async revokeSession(
    userId: string,
    sessionId: string,
    context: string | AuthRequestContext,
  ): Promise<void> {
    const session = await this.store.getSession(sessionId)
    if (!session || session.userId !== userId) throw new AuthError('SESSION_NOT_FOUND')
    await this.store.revokeSession(session.id, this.now().toISOString(), 'user_revoked')
    await this.audit(userId, 'SESSION_REVOKED', 'session', session.id, requestContext(context), {})
  }

  async revokeOtherSessions(
    userId: string,
    currentSessionId: string,
    context: string | AuthRequestContext,
  ): Promise<void> {
    const at = this.now().toISOString()
    await this.store.revokeUserSessions(userId, at, 'user_revoked_others', currentSessionId)
    await this.audit(
      userId,
      'OTHER_SESSIONS_REVOKED',
      'session',
      currentSessionId,
      requestContext(context),
      {},
    )
  }

  async disableUser(
    userId: string,
    context: string | AuthRequestContext = 'system',
  ): Promise<void> {
    if (!(await this.store.disableUser(userId, this.now().toISOString())))
      throw new AuthError('UNAUTHENTICATED')
    const auditId = await this.audit(
      userId,
      'USER_BLOCKED',
      'user',
      userId,
      requestContext(context),
      {},
    )
    await this.notifySecurity({
      auditId,
      userId,
      type: 'USER_BLOCKED',
      at: this.now().toISOString(),
    })
  }

  /** Revokes the session identified by either token. Unknown tokens are ignored. */
  async logout(
    tokens: { accessToken?: string; refreshToken?: string },
    context: string | AuthRequestContext = 'unknown',
  ): Promise<void> {
    const at = this.now().toISOString()
    const byAccess = tokens.accessToken
      ? await this.store.findSessionByAccessHash(hashToken(tokens.accessToken))
      : undefined
    const byRefresh = tokens.refreshToken
      ? await this.store.findSessionByRefreshHash(hashToken(tokens.refreshToken))
      : undefined
    const live = [byAccess, byRefresh].filter((s): s is StoredSession => !!s && !s.revokedAt)
    for (const id of new Set(live.map((s) => s.id)))
      await this.store.revokeSession(id, at, 'logout')
    const first = live[0]
    if (first)
      await this.audit(
        first.userId,
        'USER_LOGOUT',
        'session',
        first.id,
        requestContext(context),
        {},
      )
  }

  private async issueVerification(user: AuthUser, ctx: ReturnType<typeof requestContext>) {
    const at = this.now()
    const token = newToken('aev')
    const record: AuthTokenRecord = {
      id: `ver_${randomUUID()}`,
      userId: user.id,
      tokenHash: hashToken(token),
      createdAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + this.verificationTtlMs).toISOString(),
      usedAt: null,
    }
    await this.store.replaceEmailVerification(record, at.toISOString())
    await this.audit(user.id, 'EMAIL_VERIFICATION_REQUESTED', 'user', user.id, ctx, {})
    return this.deliver('verification', user, token, record.expiresAt, ctx)
  }

  private async deliver(
    kind: 'verification' | 'email-change' | 'reset',
    user: AuthUser,
    token: string,
    expiresAt: string,
    ctx: ReturnType<typeof requestContext>,
  ): Promise<DeliveryState> {
    const delivery = this.options.delivery
    if (!delivery) return 'pending'
    const message: AuthDeliveryMessage = {
      userId: user.id,
      email: user.email,
      firstName: user.firstName,
      token,
      expiresAt,
    }
    try {
      if (kind === 'verification') await delivery.sendEmailVerification(message)
      else if (kind === 'email-change') await delivery.sendEmailChange(message)
      else await delivery.sendPasswordReset(message)
      return 'sent'
    } catch {
      await this.audit(
        user.id,
        kind === 'verification'
          ? 'EMAIL_VERIFICATION_DELIVERY_FAILED'
          : kind === 'email-change'
            ? 'EMAIL_CHANGE_DELIVERY_FAILED'
            : 'PASSWORD_RESET_DELIVERY_FAILED',
        'user',
        user.id,
        ctx,
        {},
      )
      return 'pending'
    }
  }

  private async notifySecurity(event: AuthSecurityEvent): Promise<void> {
    try {
      await this.options.onSecurityEvent?.(event)
    } catch {
      // The security mutation/audit already committed. Notification enqueue failure must not
      // lie to the client by turning a completed password/email/session operation into HTTP 500.
    }
  }

  private async audit(
    actorId: string,
    action: string,
    targetType: string,
    targetId: string,
    ctx: ReturnType<typeof requestContext>,
    details: Record<string, unknown>,
  ): Promise<string> {
    const id = `aud_${randomUUID()}`
    await this.store.appendAuthAudit({
      id,
      actorId,
      action,
      targetType,
      targetId,
      at: this.now().toISOString(),
      ipHash: ctx.ipHash,
      requestId: ctx.requestId || null,
      details,
    })
    return id
  }
}
