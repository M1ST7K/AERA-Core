export type AuthUser = {
  id: string
  /** Lower-cased; unique. */
  email: string
  displayName: string
  createdAt: string
  /** Null until ownership of the email address has been proved. */
  emailVerifiedAt?: string | null
  /** Null/absent while active. Disabled accounts cannot authenticate or refresh sessions. */
  disabledAt?: string | null
}

/** Legal choices supplied by a first-party registration surface. Server time is added by AuthService. */
export type RegistrationLegalConsentInput = {
  termsVersion: string
  privacyVersion: string
  personalDataConsentVersion: string
  marketingAccepted: boolean
  marketingConsentVersion: string | null
  effectiveDate: string
  source: string
}

/** Append-only evidence of legal choices captured when the password account is created. */
export type StoredLegalConsent = RegistrationLegalConsentInput & {
  id: string
  userId: string
  /** SHA-256 of the normalized registration email, retained as evidence without duplicating plaintext. */
  emailHash: string
  client: string
  acceptedAt: string
}

export type EmailVerificationChallenge = {
  userId: string
  /** SHA-256 only. The plaintext token exists only long enough to send the email. */
  tokenHash: string
  createdAt: string
  expiresAt: string
}

export type PasswordResetChallenge = {
  userId: string
  /** SHA-256 only. Plaintext exists only in the outbound recovery message. */
  tokenHash: string
  createdAt: string
  expiresAt: string
}

/**
 * Metadata attached when a session is created. The server generates a stable id for the session
 * when the client does not provide one; userAgent is display-only and never trusted for auth.
 */
export type AuthSessionContext = {
  client: string
  deviceId?: string
  userAgent?: string
}

/** Per-account security preferences. Missing rows mean the defaults below. */
export type SecuritySettings = {
  /** Email the account owner after every successful password sign-in. On by default. */
  loginAlerts: boolean
}

export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = { loginAlerts: true }

export interface SecuritySettingsStore {
  getSecuritySettings(userId: string): Promise<SecuritySettings>
  updateSecuritySettings(
    userId: string,
    patch: Partial<SecuritySettings>,
    at: string,
  ): Promise<SecuritySettings>
}

/** An authenticator-app (TOTP) enrolment. The secret is stored only as AES-GCM ciphertext. */
export type StoredTwoFactor = {
  userId: string
  secret: { iv: string; tag: string; ciphertext: string }
  /** Null while enrolment waits for the first valid code. */
  enabledAt: string | null
  /** The last accepted 30-second step; a code is never accepted twice. */
  lastUsedStep: number | null
  /** SHA-256 hashes of unused one-time recovery codes. */
  recoveryCodeHashes: string[]
  updatedAt: string
}

export interface TwoFactorStore {
  getTwoFactor(userId: string): Promise<StoredTwoFactor | undefined>
  saveTwoFactor(row: StoredTwoFactor): Promise<void>
  deleteTwoFactor(userId: string): Promise<void>
}

/** Second sign-in factor checked by AuthService on every password sign-in. */
export interface SecondFactor {
  isRequired(userId: string): Promise<boolean>
  /** Accepts a current authenticator code or an unused recovery code (consuming it). */
  verify(userId: string, code: string): Promise<boolean>
}

/** A desktop/browser session. Only SHA-256 hashes of the tokens are ever persisted. */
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
  /** Added in migration 0013; old sessions may legitimately have no metadata row. */
  deviceId?: string | null
  userAgent?: string | null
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

/**
 * Persistence port for identities, verification/recovery challenges, legal evidence and sessions.
 * PostgreSQL in production; the memory implementation exists for tests and the local demo only.
 */
export interface AuthStore {
  /** Inserts the user, password hash and optional registration-consent evidence atomically. */
  createPasswordUser(
    user: AuthUser,
    passwordHash: string,
    legalConsent?: StoredLegalConsent,
  ): Promise<void>
  /** Local/demo seeding only: inserts the user when missing. */
  ensureUser(user: AuthUser): Promise<void>
  findUserByEmail(email: string): Promise<AuthUser | undefined>
  getUser(userId: string): Promise<AuthUser | undefined>
  getPasswordHash(userId: string): Promise<string | undefined>
  listLegalConsents(userId: string): Promise<StoredLegalConsent[]>

  /** Replaces any older challenge for the same user. */
  putEmailVerificationChallenge(challenge: EmailVerificationChallenge): Promise<void>
  getEmailVerificationChallenge(userId: string): Promise<EmailVerificationChallenge | undefined>
  /** Atomically consumes a live token and marks the user verified. */
  consumeEmailVerificationChallenge(tokenHash: string, at: string): Promise<AuthUser | undefined>

  /** Replaces the older recovery token for the same user. */
  putPasswordResetChallenge(challenge: PasswordResetChallenge): Promise<void>
  /**
   * Atomically consumes a live reset token, replaces the password hash and revokes all sessions.
   * Returns the account when the token was valid, otherwise undefined.
   */
  resetPasswordWithChallenge(
    tokenHash: string,
    passwordHash: string,
    at: string,
  ): Promise<AuthUser | undefined>

  insertSession(session: StoredSession): Promise<void>
  /** Reads one session by opaque server id. Token hashes never leave the auth package. */
  getSession(sessionId: string): Promise<StoredSession | undefined>
  /** Lists every session owned by a user so account security can project safe metadata. */
  listSessions(userId: string): Promise<StoredSession[]>
  findSessionByAccessHash(accessHash: string): Promise<StoredSession | undefined>
  findSessionByRefreshHash(refreshHash: string): Promise<StoredSession | undefined>
  findSessionByPreviousRefreshHash(refreshHash: string): Promise<StoredSession | undefined>
  /**
   * Compare-and-swap rotation: applies only while the session is not revoked and still holds
   * `expectedRefreshHash`. Returns false when another request rotated or revoked it first.
   */
  rotateSession(
    sessionId: string,
    expectedRefreshHash: string,
    next: SessionRotation,
  ): Promise<boolean>
  revokeSession(sessionId: string, at: string, reason: string): Promise<void>
  /** Disables the account and revokes every live session. Returns false when it does not exist. */
  disableUser(userId: string, at: string): Promise<boolean>
}

export const AUTH_ERROR_CODES = [
  'INVALID_CREDENTIALS',
  'EMAIL_TAKEN',
  'INVALID_EMAIL',
  'WEAK_PASSWORD',
  'INVALID_DISPLAY_NAME',
  'EMAIL_NOT_VERIFIED',
  'INVALID_VERIFICATION_TOKEN',
  'PASSWORD_RESET_INVALID',
  'EMAIL_DELIVERY_FAILED',
  'UNAUTHENTICATED',
  'ACCESS_TOKEN_EXPIRED',
  'SESSION_EXPIRED',
  'SESSION_REVOKED',
  'SESSION_NOT_FOUND',
  'REFRESH_TOKEN_REUSED',
  'REFRESH_CONFLICT',
  'REGISTRATION_CLOSED',
  'ACCOUNT_DISABLED',
  'TWO_FACTOR_REQUIRED',
  'INVALID_TWO_FACTOR_CODE',
  'PIN_SETUP_REQUIRED',
  'PIN_LOCKED',
  'PIN_REAUTH_REQUIRED',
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
