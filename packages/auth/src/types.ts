export type AuthUserStatus = 'ACTIVE' | 'BLOCKED' | 'DELETED'
export type PlatformRole = 'USER' | 'ADMIN' | 'SUPPORT'

export type AuthUser = {
  id: string
  /** Lower-cased; unique. */
  email: string
  /** Compatibility display label while clients migrate to first/last name fields. */
  displayName: string
  firstName: string
  lastName: string | null
  /** User-level UI preferences; workspace accounting settings remain workspace-owned. */
  locale?: string
  timezone?: string
  emailVerifiedAt: string | null
  status: AuthUserStatus
  /** Internal AERA authority. Missing legacy values must be treated as USER. */
  platformRole?: PlatformRole
  createdAt: string
  updatedAt: string
  /** Deprecated compatibility marker; status is authoritative. */
  disabledAt?: string | null
}

export type AuthRequestContext = {
  client: string
  deviceId?: string
  ipHash?: string | null
  userAgent?: string
  requestId?: string
}

/** Session secrets are never persisted in plaintext. */
export type StoredSession = {
  id: string
  userId: string
  accessHash: string
  accessExpiresAt: string
  refreshHash: string
  /** The refresh hash this one replaced; presenting it again means the token was replayed. */
  previousRefreshHash: string | null
  refreshExpiresAt: string
  client: string
  deviceId: string
  ipHash: string | null
  userAgent: string
  createdAt: string
  lastUsedAt: string
  revokedAt: string | null
  revokedReason: string | null
}

export type SessionRotation = Pick<
  StoredSession,
  | 'accessHash'
  | 'accessExpiresAt'
  | 'refreshHash'
  | 'previousRefreshHash'
  | 'refreshExpiresAt'
  | 'lastUsedAt'
>

export type AuthEmailChangeRecord = {
  id: string
  userId: string
  email: string
  tokenHash: string
  createdAt: string
  expiresAt: string
  usedAt: string | null
}

export type AuthTokenRecord = {
  id: string
  userId: string
  tokenHash: string
  createdAt: string
  expiresAt: string
  usedAt: string | null
}

export type AuthDeliveryMessage = {
  userId: string
  email: string
  firstName: string
  token: string
  expiresAt: string
}

export type AuthAuditEvent = {
  id: string
  actorId: string
  action: string
  targetType: string
  targetId: string
  at: string
  ipHash: string | null
  requestId: string | null
  details: Record<string, unknown>
}

/**
 * Persistence port for identities, lifecycle tokens, sessions and pre-workspace security audit.
 * PostgreSQL is authoritative in production; memory exists only for tests/local demo.
 */
export interface AuthStore {
  /** Inserts the user and password hash together; throws EmailTakenError on conflict. */
  createPasswordUser(user: AuthUser, passwordHash: string): Promise<void>
  /** Local/demo seeding only: inserts the user when missing. */
  ensureUser(user: AuthUser): Promise<void>
  findUserByEmail(email: string): Promise<AuthUser | undefined>
  getUser(userId: string): Promise<AuthUser | undefined>
  listUsers(query?: string, limit?: number): Promise<AuthUser[]>
  getPasswordHash(userId: string): Promise<string | undefined>
  updateUserProfile(
    userId: string,
    patch: {
      firstName?: string
      lastName?: string | null
      locale?: string
      timezone?: string
    },
    at: string,
  ): Promise<AuthUser | undefined>
  replaceEmailChange(record: AuthEmailChangeRecord, invalidatedAt: string): Promise<void>
  confirmEmailChange(
    tokenHash: string,
    at: string,
  ): Promise<AuthUser | undefined>
  changePassword(
    userId: string,
    passwordHash: string,
    at: string,
    exceptSessionId: string,
  ): Promise<AuthUser | undefined>

  replaceEmailVerification(record: AuthTokenRecord, invalidatedAt: string): Promise<void>
  verifyEmailWithToken(tokenHash: string, at: string): Promise<AuthUser | undefined>
  replacePasswordReset(record: AuthTokenRecord, invalidatedAt: string): Promise<void>
  resetPasswordWithToken(
    tokenHash: string,
    passwordHash: string,
    at: string,
  ): Promise<AuthUser | undefined>

  insertSession(session: StoredSession): Promise<void>
  getSession(sessionId: string): Promise<StoredSession | undefined>
  listSessions(userId: string): Promise<StoredSession[]>
  findSessionByAccessHash(accessHash: string): Promise<StoredSession | undefined>
  findSessionByRefreshHash(refreshHash: string): Promise<StoredSession | undefined>
  findSessionByPreviousRefreshHash(refreshHash: string): Promise<StoredSession | undefined>
  /**
   * Compare-and-swap rotation: applies only while the session is not revoked and still holds
   * expectedRefreshHash. Returns false when another request rotated or revoked it first.
   */
  rotateSession(
    sessionId: string,
    expectedRefreshHash: string,
    next: SessionRotation,
  ): Promise<boolean>
  revokeSession(sessionId: string, at: string, reason: string): Promise<void>
  revokeUserSessions(
    userId: string,
    at: string,
    reason: string,
    exceptSessionId?: string,
  ): Promise<void>
  /** Blocks the account and revokes every live session. */
  disableUser(userId: string, at: string): Promise<boolean>

  /** Uses the existing append-only audit log with workspace_id = null before a workspace exists. */
  appendAuthAudit(event: AuthAuditEvent): Promise<void>
  /** Internal support projection only; returns identity audit without session/token hashes. */
  listAuthAudit(userId?: string, limit?: number): Promise<AuthAuditEvent[]>
}

export const AUTH_ERROR_CODES = [
  'INVALID_CREDENTIALS',
  'EMAIL_TAKEN',
  'INVALID_EMAIL',
  'WEAK_PASSWORD',
  'INVALID_DISPLAY_NAME',
  'UNAUTHENTICATED',
  'ACCESS_TOKEN_EXPIRED',
  'SESSION_EXPIRED',
  'SESSION_REVOKED',
  'SESSION_NOT_FOUND',
  'REFRESH_TOKEN_REUSED',
  'REFRESH_CONFLICT',
  'REGISTRATION_CLOSED',
  'ACCOUNT_DISABLED',
  'EMAIL_NOT_VERIFIED',
  'EMAIL_VERIFICATION_INVALID',
  'PASSWORD_RESET_INVALID',
  'EMAIL_CHANGE_INVALID',
] as const
export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number]

export class AuthError extends Error {
  constructor(readonly code: AuthErrorCode) {
    super(code)
    this.name = 'AuthError'
  }
}

export class EmailTakenError extends AuthError {
  constructor() {
    super('EMAIL_TAKEN')
    this.name = 'EmailTakenError'
  }
}
