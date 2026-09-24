import {
  EmailTakenError,
  type AuthStore,
  type AuthUser,
  type SessionRotation,
  type StoredSession,
} from './types'

/** Tests and the local demo only; production composition requires the PostgreSQL store. */
export class MemoryAuthStore implements AuthStore {
  private readonly users = new Map<string, AuthUser>()
  private readonly passwords = new Map<string, string>()
  private readonly sessions = new Map<string, StoredSession>()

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

  async getPasswordHash(userId: string): Promise<string | undefined> {
    return this.passwords.get(userId)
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
    for (const session of this.sessions.values())
      if (session.userId === userId && !session.revokedAt)
        Object.assign(session, { revokedAt: at, revokedReason: 'account_disabled' })
    return true
  }
}
