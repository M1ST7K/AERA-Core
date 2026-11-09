import {
  DEFAULT_SECURITY_SETTINGS,
  EmailTakenError,
  type AuthStore,
  type AuthUser,
  type EmailVerificationChallenge,
  type PasswordResetChallenge,
  type SecuritySettings,
  type SecuritySettingsStore,
  type SessionRotation,
  type StoredLegalConsent,
  type StoredSession,
  type StoredTwoFactor,
  type TwoFactorStore,
} from './types'

/** Tests and the local demo only; production composition requires the PostgreSQL store. */
export class MemoryAuthStore implements AuthStore {
  private readonly users = new Map<string, AuthUser>()
  private readonly passwords = new Map<string, string>()
  private readonly sessions = new Map<string, StoredSession>()
  private readonly verificationChallenges = new Map<string, EmailVerificationChallenge>()
  private readonly resetChallenges = new Map<string, PasswordResetChallenge>()
  private readonly legalConsents: StoredLegalConsent[] = []

  async createPasswordUser(
    user: AuthUser,
    passwordHash: string,
    legalConsent?: StoredLegalConsent,
  ): Promise<void> {
    if ([...this.users.values()].some((u) => u.email === user.email)) throw new EmailTakenError()
    this.users.set(user.id, { ...user })
    this.passwords.set(user.id, passwordHash)
    if (legalConsent) this.legalConsents.push({ ...legalConsent })
  }

  async ensureUser(user: AuthUser): Promise<void> {
    if (!this.users.has(user.id)) this.users.set(user.id, { ...user })
  }

  async findUserByEmail(email: string): Promise<AuthUser | undefined> {
    const user = [...this.users.values()].find((u) => u.email === email)
    return user ? { ...user } : undefined
  }

  async getUser(userId: string): Promise<AuthUser | undefined> {
    const user = this.users.get(userId)
    return user ? { ...user } : undefined
  }

  /** Demo/test profile mutation used by the shared team directory. */
  async updateDisplayName(userId: string, displayName: string): Promise<AuthUser | undefined> {
    const user = this.users.get(userId)
    if (!user || user.disabledAt) return undefined
    user.displayName = displayName
    return { ...user }
  }

  async getPasswordHash(userId: string): Promise<string | undefined> {
    return this.passwords.get(userId)
  }

  async listLegalConsents(userId: string): Promise<StoredLegalConsent[]> {
    return this.legalConsents.filter((item) => item.userId === userId).map((item) => ({ ...item }))
  }

  async putEmailVerificationChallenge(challenge: EmailVerificationChallenge): Promise<void> {
    this.verificationChallenges.set(challenge.userId, { ...challenge })
  }

  async getEmailVerificationChallenge(
    userId: string,
  ): Promise<EmailVerificationChallenge | undefined> {
    const challenge = this.verificationChallenges.get(userId)
    return challenge ? { ...challenge } : undefined
  }

  async consumeEmailVerificationChallenge(
    tokenHash: string,
    at: string,
  ): Promise<AuthUser | undefined> {
    const challenge = [...this.verificationChallenges.values()].find(
      (item) => item.tokenHash === tokenHash,
    )
    if (!challenge || challenge.expiresAt <= at) return undefined
    const user = this.users.get(challenge.userId)
    if (!user || user.disabledAt || user.emailVerifiedAt) return undefined
    this.verificationChallenges.delete(challenge.userId)
    user.emailVerifiedAt = at
    // The original registration tokens must never become an authenticated session
    // when the mailbox owner later verifies the account.
    for (const session of this.sessions.values()) {
      if (session.userId === user.id && !session.revokedAt) {
        session.revokedAt = at
        session.revokedReason = 'email_verified'
      }
    }
    return { ...user }
  }

  async putPasswordResetChallenge(challenge: PasswordResetChallenge): Promise<void> {
    this.resetChallenges.set(challenge.userId, { ...challenge })
  }

  async resetPasswordWithChallenge(
    tokenHash: string,
    passwordHash: string,
    at: string,
  ): Promise<AuthUser | undefined> {
    const challenge = [...this.resetChallenges.values()].find(
      (item) => item.tokenHash === tokenHash,
    )
    if (!challenge || challenge.expiresAt <= at) return undefined
    const user = this.users.get(challenge.userId)
    if (!user || user.disabledAt) return undefined
    this.passwords.set(user.id, passwordHash)
    this.resetChallenges.delete(user.id)
    for (const session of this.sessions.values())
      if (session.userId === user.id && !session.revokedAt)
        Object.assign(session, { revokedAt: at, revokedReason: 'password_reset' })
    return { ...user }
  }

  async insertSession(session: StoredSession): Promise<void> {
    this.sessions.set(session.id, { ...session })
  }

  async getSession(sessionId: string): Promise<StoredSession | undefined> {
    const session = this.sessions.get(sessionId)
    return session ? { ...session } : undefined
  }

  async listSessions(userId: string): Promise<StoredSession[]> {
    return [...this.sessions.values()]
      .filter((session) => session.userId === userId)
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
      .map((session) => ({ ...session }))
  }

  private find(predicate: (s: StoredSession) => boolean): StoredSession | undefined {
    const session = [...this.sessions.values()].find(predicate)
    return session ? { ...session } : undefined
  }

  async findSessionByAccessHash(accessHash: string) {
    return this.find((s) => s.accessHash === accessHash)
  }

  async findSessionByRefreshHash(refreshHash: string) {
    return this.find((s) => s.refreshHash === refreshHash)
  }

  async findSessionByPreviousRefreshHash(refreshHash: string) {
    return this.find((s) => s.previousRefreshHash === refreshHash)
  }

  async rotateSession(
    sessionId: string,
    expectedRefreshHash: string,
    next: SessionRotation,
  ): Promise<boolean> {
    const session = this.sessions.get(sessionId)
    if (!session || session.revokedAt || session.refreshHash !== expectedRefreshHash) return false
    Object.assign(session, next)
    return true
  }

  async revokeSession(sessionId: string, at: string, reason: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session && !session.revokedAt)
      Object.assign(session, { revokedAt: at, revokedReason: reason })
  }

  async disableUser(userId: string, at: string): Promise<boolean> {
    const user = this.users.get(userId)
    if (!user) return false
    user.disabledAt = at
    this.verificationChallenges.delete(userId)
    this.resetChallenges.delete(userId)
    for (const session of this.sessions.values())
      if (session.userId === userId && !session.revokedAt)
        Object.assign(session, { revokedAt: at, revokedReason: 'account_disabled' })
    return true
  }
}

/** In-memory security preferences for the local demo and tests. */
export class MemorySecuritySettingsStore implements SecuritySettingsStore {
  private readonly settings = new Map<string, SecuritySettings>()

  async getSecuritySettings(userId: string): Promise<SecuritySettings> {
    return { ...(this.settings.get(userId) ?? DEFAULT_SECURITY_SETTINGS) }
  }

  async updateSecuritySettings(
    userId: string,
    patch: Partial<SecuritySettings>,
  ): Promise<SecuritySettings> {
    const next = { ...(await this.getSecuritySettings(userId)), ...patch }
    this.settings.set(userId, next)
    return { ...next }
  }
}

/** In-memory authenticator enrolments for the local demo and tests. */
export class MemoryTwoFactorStore implements TwoFactorStore {
  private readonly rows = new Map<string, StoredTwoFactor>()

  async getTwoFactor(userId: string): Promise<StoredTwoFactor | undefined> {
    const row = this.rows.get(userId)
    return row ? structuredClone(row) : undefined
  }

  async saveTwoFactor(row: StoredTwoFactor): Promise<void> {
    this.rows.set(row.userId, structuredClone(row))
  }

  async deleteTwoFactor(userId: string): Promise<void> {
    this.rows.delete(userId)
  }
}
