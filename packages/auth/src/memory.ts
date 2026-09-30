import {
  EmailTakenError,
  type AuthAuditEvent,
  type AuthDeliveryMessage,
  type AuthEmailChangeRecord,
  type AuthStore,
  type AuthTokenRecord,
  type AuthUser,
  type SessionRotation,
  type StoredSession,
} from './types'
import type { AuthDelivery } from './service'

/** Tests and local demo only; production composition requires PostgreSQL. */
export class MemoryAuthStore implements AuthStore {
  private readonly users = new Map<string, AuthUser>()
  private readonly passwords = new Map<string, string>()
  private readonly sessions = new Map<string, StoredSession>()
  private readonly emailChanges = new Map<string, AuthEmailChangeRecord>()
  private readonly verifications = new Map<string, AuthTokenRecord>()
  private readonly resets = new Map<string, AuthTokenRecord>()
  private readonly audit: AuthAuditEvent[] = []

  async createPasswordUser(user: AuthUser, passwordHash: string): Promise<void> {
    if ([...this.users.values()].some((u) => u.email === user.email)) throw new EmailTakenError()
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

  async listUsers(query = '', limit = 50): Promise<AuthUser[]> {
    const normalized = query.trim().toLowerCase()
    return [...this.users.values()]
      .filter((user) =>
        normalized.length === 0
          ? true
          : [user.id, user.email, user.displayName]
              .join(' ')
              .toLowerCase()
              .includes(normalized),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.min(limit, 100)))
      .map((user) => ({ ...user, platformRole: user.platformRole ?? 'USER' }))
  }

  async getPasswordHash(userId: string): Promise<string | undefined> {
    return this.passwords.get(userId)
  }

  async updateUserProfile(
    userId: string,
    patch: {
      firstName?: string
      lastName?: string | null
      locale?: string
      timezone?: string
    },
    at: string,
  ): Promise<AuthUser | undefined> {
    const user = this.users.get(userId)
    if (!user || user.status !== 'ACTIVE') return undefined
    Object.assign(user, patch)
    user.displayName = [user.firstName, user.lastName].filter(Boolean).join(' ')
    user.updatedAt = at
    return { ...user }
  }

  async replaceEmailChange(
    record: AuthEmailChangeRecord,
    invalidatedAt: string,
  ): Promise<void> {
    for (const item of this.emailChanges.values())
      if (item.userId === record.userId && !item.usedAt) item.usedAt = invalidatedAt
    this.emailChanges.set(record.tokenHash, { ...record })
  }

  async confirmEmailChange(tokenHash: string, at: string): Promise<AuthUser | undefined> {
    const record = this.emailChanges.get(tokenHash)
    if (!record || record.usedAt || record.expiresAt <= at) return undefined
    const user = this.users.get(record.userId)
    if (!user || user.status !== 'ACTIVE') return undefined
    if ([...this.users.values()].some((candidate) => candidate.id !== user.id && candidate.email === record.email))
      throw new EmailTakenError()
    record.usedAt = at
    user.email = record.email
    user.emailVerifiedAt = at
    user.updatedAt = at
    await this.revokeUserSessions(user.id, at, 'email_changed')
    return { ...user }
  }

  async changePassword(
    userId: string,
    passwordHash: string,
    at: string,
    exceptSessionId: string,
  ): Promise<AuthUser | undefined> {
    const user = this.users.get(userId)
    if (!user || user.status !== 'ACTIVE') return undefined
    this.passwords.set(userId, passwordHash)
    user.updatedAt = at
    await this.revokeUserSessions(userId, at, 'password_changed', exceptSessionId)
    return { ...user }
  }

  async replaceEmailVerification(record: AuthTokenRecord, invalidatedAt: string): Promise<void> {
    for (const item of this.verifications.values())
      if (item.userId === record.userId && !item.usedAt) item.usedAt = invalidatedAt
    this.verifications.set(record.tokenHash, { ...record })
  }

  async verifyEmailWithToken(tokenHash: string, at: string): Promise<AuthUser | undefined> {
    const record = this.verifications.get(tokenHash)
    if (!record || record.usedAt || record.expiresAt <= at) return undefined
    record.usedAt = at
    const user = this.users.get(record.userId)
    if (!user || user.status !== 'ACTIVE') return undefined
    user.emailVerifiedAt ??= at
    user.updatedAt = at
    return { ...user }
  }

  async replacePasswordReset(record: AuthTokenRecord, invalidatedAt: string): Promise<void> {
    for (const item of this.resets.values())
      if (item.userId === record.userId && !item.usedAt) item.usedAt = invalidatedAt
    this.resets.set(record.tokenHash, { ...record })
  }

  async resetPasswordWithToken(
    tokenHash: string,
    passwordHash: string,
    at: string,
  ): Promise<AuthUser | undefined> {
    const record = this.resets.get(tokenHash)
    if (!record || record.usedAt || record.expiresAt <= at) return undefined
    const user = this.users.get(record.userId)
    if (!user || user.status !== 'ACTIVE') return undefined
    record.usedAt = at
    this.passwords.set(user.id, passwordHash)
    user.updatedAt = at
    await this.revokeUserSessions(user.id, at, 'password_reset')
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
      .filter((s) => s.userId === userId)
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
      .map((s) => ({ ...s }))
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

  async revokeUserSessions(
    userId: string,
    at: string,
    reason: string,
    exceptSessionId?: string,
  ): Promise<void> {
    for (const session of this.sessions.values()) {
      if (session.userId === userId && session.id !== exceptSessionId && !session.revokedAt)
        Object.assign(session, { revokedAt: at, revokedReason: reason })
    }
  }

  async disableUser(userId: string, at: string): Promise<boolean> {
    const user = this.users.get(userId)
    if (!user) return false
    user.status = 'BLOCKED'
    user.disabledAt = at
    user.updatedAt = at
    await this.revokeUserSessions(userId, at, 'account_disabled')
    return true
  }

  async appendAuthAudit(event: AuthAuditEvent): Promise<void> {
    this.audit.push(structuredClone(event))
  }

  async listAuthAudit(userId?: string, limit = 100): Promise<AuthAuditEvent[]> {
    return this.audit
      .filter(
        (event) =>
          userId === undefined ||
          event.actorId === userId ||
          (event.targetType === 'user' && event.targetId === userId),
      )
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, Math.max(1, Math.min(limit, 200)))
      .map((event) => structuredClone(event))
  }
}

/** Captures plaintext delivery tokens only in tests/local demo; never use in production. */
export class MemoryAuthDelivery implements AuthDelivery {
  readonly verification: AuthDeliveryMessage[] = []
  readonly emailChange: AuthDeliveryMessage[] = []
  readonly passwordReset: AuthDeliveryMessage[] = []

  async sendEmailVerification(message: AuthDeliveryMessage): Promise<void> {
    this.verification.push({ ...message })
  }

  async sendEmailChange(message: AuthDeliveryMessage): Promise<void> {
    this.emailChange.push({ ...message })
  }

  async sendPasswordReset(message: AuthDeliveryMessage): Promise<void> {
    this.passwordReset.push({ ...message })
  }
}
