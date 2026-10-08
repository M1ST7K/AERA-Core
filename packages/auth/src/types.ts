export type RegistrationLegalAcceptance = {
  /** Published Terms version explicitly accepted during self-service registration. */
  termsVersion: string
  /** Published Privacy policy version explicitly accepted during self-service registration. */
  privacyPolicyVersion: string
  /** Server timestamp; never supplied by the browser. */
  acceptedAt: string
}

export type AuthUser = {
  id: string
  /** Lower-cased; unique. */
  email: string
  /** E.164 phone number for registrations that use phone verification. */
  phone?: string | null
  displayName: string
  createdAt: string
  /** Immutable evidence of the legal versions accepted at first self-service phone registration. */
  registrationLegalAcceptance?: RegistrationLegalAcceptance | null
  /** Null until ownership of the email address has been proved. */
  emailVerifiedAt?: string | null
  /** Null until ownership of the phone number has been proved. */
  phoneVerifiedAt?: string | null
  /** Null/absent while active. Disabled accounts cannot authenticate or refresh sessions. */
  disabledAt?: string | null
}

export type EmailVerificationChallenge = {
  userId: string
  /** SHA-256 only. The plaintext token exists only long enough to send the email. */
  tokenHash: string
  createdAt: string
  expiresAt: string
}

export type PhoneVerificationChallenge = {
  userId: string
  /** Opaque request identifier issued by the phone-verification provider. */
  requestId: string
  createdAt: string
  expiresAt: string
}

/** A desktop session. Only SHA-256 hashes of the tokens are ever persisted. */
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
 * Persistence port for identities, verification challenges and sessions. PostgreSQL in
 * production; the memory implementation exists for tests and the local demo only.
 */
export interface AuthStore {
  /** Inserts the user and their password hash together; throws EmailTakenError on conflict. */
  createPasswordUser(user: AuthUser, passwordHash: string): Promise<void>
  /** Local/demo seeding only: inserts the user when missing. */
  ensureUser(user: AuthUser): Promise<void>
  findUserByEmail(email: string): Promise<AuthUser | undefined>
  getUser(userId: string): Promise<AuthUser | undefined>
  getPasswordHash(userId: string): Promise<string | undefined>
  /**
   * Records the first legal versions accepted for a phone registration. The first record wins;
   * later phone corrections/resends must never rewrite registration evidence.
   */
  recordRegistrationLegalAcceptance(
    userId: string,
    acceptance: RegistrationLegalAcceptance,
  ): Promise<boolean>
  /**
   * Changes the phone only while its ownership is still pending and clears every old challenge.
   * Registration legal acceptance is immutable and must survive this correction.
   * Returns undefined when the account cannot be corrected anymore.
   */
  replacePendingPhone(userId: string, phone: string): Promise<AuthUser | undefined>

  /** Replaces any older challenge for the same user. */
  putEmailVerificationChallenge(challenge: EmailVerificationChallenge): Promise<void>
  getEmailVerificationChallenge(userId: string): Promise<EmailVerificationChallenge | undefined>
  /** Atomically consumes a live token and marks the email verified. */
  consumeEmailVerificationChallenge(tokenHash: string, at: string): Promise<AuthUser | undefined>

  /**
   * Stores the provider request only while this user's phone is still unverified.
   * Returns false when verification won a race with an in-flight send; callers must treat that
   * as a successful no-op rather than restoring challenge state or reporting delivery failure.
   */
  putPhoneVerificationChallenge(challenge: PhoneVerificationChallenge): Promise<boolean>
  getPhoneVerificationChallenge(userId: string): Promise<PhoneVerificationChallenge | undefined>
  /**
   * Atomically claims a resend slot when no send happened after `notAfter`.
   * This serializes concurrent resends across API instances before contacting the provider.
   */
  claimPhoneVerificationResend(userId: string, at: string, notAfter: string): Promise<boolean>
  /** Atomically consumes a live provider request and marks the phone verified. */
  consumePhoneVerificationChallenge(requestId: string, at: string): Promise<AuthUser | undefined>

  insertSession(session: StoredSession): Promise<void>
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
  'INVALID_PHONE',
  'WEAK_PASSWORD',
  'INVALID_DISPLAY_NAME',
  'EMAIL_NOT_VERIFIED',
  'VERIFICATION_REQUIRED',
  'INVALID_VERIFICATION_TOKEN',
  'INVALID_PHONE_CODE',
  'EMAIL_DELIVERY_FAILED',
  'PHONE_DELIVERY_FAILED',
  'PHONE_VERIFICATION_UNAVAILABLE',
  'UNAUTHENTICATED',
  'ACCESS_TOKEN_EXPIRED',
  'SESSION_EXPIRED',
  'SESSION_REVOKED',
  'REFRESH_TOKEN_REUSED',
  'REFRESH_CONFLICT',
  'REGISTRATION_CLOSED',
  'ACCOUNT_DISABLED',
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
