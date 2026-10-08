import {
  EmailTakenError,
  type AuthStore,
  type AuthUser,
  type EmailVerificationChallenge,
  type PhoneVerificationChallenge,
  type RegistrationLegalAcceptance,
  type SessionRotation,
  type StoredSession,
} from './types'

/** Tests and the local demo only; production composition requires the PostgreSQL store. */
export class MemoryAuthStore implements AuthStore {
  private readonly users = new Map<string, AuthUser>()
  private readonly passwords = new Map<string, string>()
  private readonly sessions = new Map<string, StoredSession>()
  private readonly verificationChallenges = new Map<string, EmailVerificationChallenge>()
  private readonly phoneVerificationChallenges = new Map<string, PhoneVerificationChallenge>()
  private readonly phoneVerificationResendClaims = new Map<string, string>()

  async createPasswordUser(user: AuthUser, passwordHash: string): Promise<void> {
    if (
      [...this.users.values()].some(
        (u) =>
          u.email === user.email ||
          (!!user.phone &&
            !!user.phoneVerifiedAt &&
            u.phone === user.phone &&
            !!u.phoneVerifiedAt),
      )
    )
      throw new EmailTakenError()
    this.users.set(user.id, { ...user })
    this.passwords.set(user.id, passwordHash)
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

  async getPasswordHash(userId: string): Promise<string | undefined> {
    return this.passwords.get(userId)
  }

  async recordRegistrationLegalAcceptance(
    userId: string,
    acceptance: RegistrationLegalAcceptance,
  ): Promise<boolean> {
    const user = this.users.get(userId)
    if (!user || !user.phone) return false
    if (!user.registrationLegalAcceptance)
      user.registrationLegalAcceptance = { ...acceptance }
    return true
  }

  async replacePendingPhone(userId: string, phone: string): Promise<AuthUser | undefined> {
    const user = this.users.get(userId)
    if (!user || user.disabledAt || !user.phone || user.phoneVerifiedAt) return undefined
    user.phone = phone
    this.phoneVerificationChallenges.delete(userId)
    this.phoneVerificationResendClaims.delete(userId)
    return { ...user }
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
    if (!user || user.disabledAt) return undefined
    this.verificationChallenges.delete(challenge.userId)
    user.emailVerifiedAt = at
    return { ...user }
  }

  async putPhoneVerificationChallenge(challenge: PhoneVerificationChallenge): Promise<boolean> {
    const user = this.users.get(challenge.userId)
    if (!user || user.disabledAt || user.phoneVerifiedAt) {
      this.phoneVerificationResendClaims.delete(challenge.userId)
      return false
    }
    this.phoneVerificationChallenges.set(challenge.userId, { ...challenge })
    this.phoneVerificationResendClaims.delete(challenge.userId)
    return true
  }

  async getPhoneVerificationChallenge(
    userId: string,
  ): Promise<PhoneVerificationChallenge | undefined> {
    const challenge = this.phoneVerificationChallenges.get(userId)
    return challenge ? { ...challenge } : undefined
  }

  async claimPhoneVerificationResend(
    userId: string,
    at: string,
    notAfter: string,
  ): Promise<boolean> {
    const user = this.users.get(userId)
    if (!user || user.disabledAt || user.phoneVerifiedAt) return false
    const challengeAt = this.phoneVerificationChallenges.get(userId)?.createdAt
    const claimedAt = this.phoneVerificationResendClaims.get(userId)
    const latest = [challengeAt, claimedAt]
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1)
    if (latest && latest > notAfter) return false
    this.phoneVerificationResendClaims.set(userId, at)
    return true
  }

  async consumePhoneVerificationChallenge(
    requestId: string,
    at: string,
  ): Promise<AuthUser | undefined> {
    const challenge = [...this.phoneVerificationChallenges.values()].find(
      (item) => item.requestId === requestId,
    )
    if (!challenge || challenge.expiresAt <= at) return undefined
    const user = this.users.get(challenge.userId)
    if (!user || user.disabledAt || !user.phone) return undefined
    const phoneTaken = [...this.users.values()].some(
      (candidate) =>
        candidate.id !== user.id &&
        candidate.phone === user.phone &&
        Boolean(candidate.phoneVerifiedAt),
    )
    if (phoneTaken) return undefined
    this.phoneVerificationChallenges.delete(challenge.userId)
    this.phoneVerificationResendClaims.delete(challenge.userId)
    user.phoneVerifiedAt = at
    return { ...user }
  }

  async insertSession(session: StoredSession): Promise<void> {
    this.sessions.set(session.id, { ...session })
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
    this.phoneVerificationChallenges.delete(userId)
    this.phoneVerificationResendClaims.delete(userId)
    for (const session of this.sessions.values())
      if (session.userId === userId && !session.revokedAt)
        Object.assign(session, { revokedAt: at, revokedReason: 'account_disabled' })
    return true
  }
}
