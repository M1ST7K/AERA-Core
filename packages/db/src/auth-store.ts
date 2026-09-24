import {
  EmailTakenError,
  type AuthStore,
  type AuthUser,
  type SessionRotation,
  type StoredSession,
} from '@aera/auth'
import { and, eq, isNull, type SQL } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function toUser(row: typeof s.users.$inferSelect): AuthUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    createdAt: iso(row.createdAt),
    disabledAt: isoOrNull(row.disabledAt),
  }
}

function toSession(row: typeof s.authSessions.$inferSelect): StoredSession {
  return {
    ...row,
    accessExpiresAt: iso(row.accessExpiresAt),
    refreshExpiresAt: iso(row.refreshExpiresAt),
    createdAt: iso(row.createdAt),
    lastUsedAt: iso(row.lastUsedAt),
    revokedAt: isoOrNull(row.revokedAt),
  }
}

function isUniqueViolation(error: unknown): boolean {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause)
    if ((e as { code?: unknown }).code === '23505') return true
  return false
}

/** Production identity and session persistence; survives API restarts and scales across instances. */
export class DrizzleAuthStore implements AuthStore {
  constructor(private readonly db: AeraDatabase) {}

  async createPasswordUser(user: AuthUser, passwordHash: string): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(s.users).values(user)
        await tx.insert(s.passwordCredentials).values({ userId: user.id, passwordHash })
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw new EmailTakenError()
      throw error
    }
  }

  async ensureUser(user: AuthUser): Promise<void> {
    await this.db.insert(s.users).values(user).onConflictDoNothing()
  }

  async findUserByEmail(email: string): Promise<AuthUser | undefined> {
    const [row] = await this.db.select().from(s.users).where(eq(s.users.email, email)).limit(1)
    return row ? toUser(row) : undefined
  }

  async getUser(userId: string): Promise<AuthUser | undefined> {
    const [row] = await this.db.select().from(s.users).where(eq(s.users.id, userId)).limit(1)
    return row ? toUser(row) : undefined
  }

  async getPasswordHash(userId: string): Promise<string | undefined> {
    const [row] = await this.db
      .select({ hash: s.passwordCredentials.passwordHash })
      .from(s.passwordCredentials)
      .where(eq(s.passwordCredentials.userId, userId))
      .limit(1)
    return row?.hash
  }

  async insertSession(session: StoredSession): Promise<void> {
    await this.db.insert(s.authSessions).values(session)
  }

  private async findBy(condition: SQL) {
    const [row] = await this.db.select().from(s.authSessions).where(condition).limit(1)
    return row ? toSession(row) : undefined
  }

  findSessionByAccessHash(accessHash: string) {
    return this.findBy(eq(s.authSessions.accessHash, accessHash))
  }

  findSessionByRefreshHash(refreshHash: string) {
    return this.findBy(eq(s.authSessions.refreshHash, refreshHash))
  }

  findSessionByPreviousRefreshHash(refreshHash: string) {
    return this.findBy(eq(s.authSessions.previousRefreshHash, refreshHash))
  }

  async rotateSession(
    sessionId: string,
    expectedRefreshHash: string,
    next: SessionRotation,
  ): Promise<boolean> {
    const rows = await this.db
      .update(s.authSessions)
      .set(next)
      .where(
        and(
          eq(s.authSessions.id, sessionId),
          eq(s.authSessions.refreshHash, expectedRefreshHash),
          isNull(s.authSessions.revokedAt),
        ),
      )
      .returning({ id: s.authSessions.id })
    return rows.length === 1
  }

  async revokeSession(sessionId: string, at: string, reason: string): Promise<void> {
    await this.db
      .update(s.authSessions)
      .set({ revokedAt: at, revokedReason: reason })
      .where(and(eq(s.authSessions.id, sessionId), isNull(s.authSessions.revokedAt)))
  }

  async disableUser(userId: string, at: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const users = await tx
        .update(s.users)
        .set({ disabledAt: at })
        .where(eq(s.users.id, userId))
        .returning({ id: s.users.id })
      if (users.length !== 1) return false
      await tx
        .update(s.authSessions)
        .set({ revokedAt: at, revokedReason: 'account_disabled' })
        .where(and(eq(s.authSessions.userId, userId), isNull(s.authSessions.revokedAt)))
      return true
    })
  }
}
