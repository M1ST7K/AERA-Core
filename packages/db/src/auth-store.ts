import {
  EmailTakenError,
  type AuthAuditEvent,
  type AuthEmailChangeRecord,
  type AuthStore,
  type AuthTokenRecord,
  type AuthUser,
  type SessionRotation,
  type StoredSession,
} from '@aera/auth'
import { and, desc, eq, gt, ilike, isNull, ne, or, type SQL } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function toUser(row: typeof s.users.$inferSelect): AuthUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    firstName: row.firstName,
    lastName: row.lastName,
    locale: row.locale,
    timezone: row.timezone,
    emailVerifiedAt: isoOrNull(row.emailVerifiedAt),
    status: row.status,
    platformRole: row.platformRole,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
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

/** Production identity/session persistence; survives API restarts and scales across instances. */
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

  async listUsers(query = '', limit = 50): Promise<AuthUser[]> {
    const normalized = query.trim()
    const pattern = `%${normalized.replace(/[\\%_]/g, '\\  async listUsers(query = '', limit = 50): Promise<AuthUser[]> {
    const normalized = query.trim()
    const capped = Math.max(1, Math.min(limit, 100))
    const rows = normalized
      ? await this.db
')}%`
    const capped = Math.max(1, Math.min(limit, 100))
    const rows = normalized
      ? await this.db
          .select()
          .from(s.users)
          .where(
            or(
              ilike(s.users.id, pattern),
              ilike(s.users.email, pattern),
              ilike(s.users.displayName, pattern),
            ),
          )
          .orderBy(desc(s.users.createdAt))
          .limit(capped)
      : await this.db.select().from(s.users).orderBy(desc(s.users.createdAt)).limit(capped)
    return rows.map(toUser)
  }

  async getPasswordHash(userId: string): Promise<string | undefined> {
    const [row] = await this.db
      .select({ hash: s.passwordCredentials.passwordHash })
      .from(s.passwordCredentials)
      .where(eq(s.passwordCredentials.userId, userId))
      .limit(1)
    return row?.hash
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
    const [current] = await this.db
      .select()
      .from(s.users)
      .where(and(eq(s.users.id, userId), eq(s.users.status, 'ACTIVE')))
      .limit(1)
    if (!current) return undefined

    const firstName = patch.firstName ?? current.firstName
    const lastName = patch.lastName === undefined ? current.lastName : patch.lastName
    const [row] = await this.db
      .update(s.users)
      .set({
        ...(patch.firstName !== undefined ? { firstName: patch.firstName } : {}),
        ...(patch.lastName !== undefined ? { lastName: patch.lastName } : {}),
        ...(patch.locale !== undefined ? { locale: patch.locale } : {}),
        ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
        displayName: [firstName, lastName].filter(Boolean).join(' '),
        updatedAt: at,
      })
      .where(and(eq(s.users.id, userId), eq(s.users.status, 'ACTIVE')))
      .returning()
    return row ? toUser(row) : undefined
  }

  async replaceEmailChange(
    record: AuthEmailChangeRecord,
    invalidatedAt: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(s.emailChangeRequests)
        .set({ usedAt: invalidatedAt })
        .where(
          and(
            eq(s.emailChangeRequests.userId, record.userId),
            isNull(s.emailChangeRequests.usedAt),
          ),
        )
      await tx.insert(s.emailChangeRequests).values(record)
    })
  }

  async confirmEmailChange(tokenHash: string, at: string): Promise<AuthUser | undefined> {
    try {
      return await this.db.transaction(async (tx) => {
        const [request] = await tx
          .update(s.emailChangeRequests)
          .set({ usedAt: at })
          .where(
            and(
              eq(s.emailChangeRequests.tokenHash, tokenHash),
              isNull(s.emailChangeRequests.usedAt),
              gt(s.emailChangeRequests.expiresAt, at),
            ),
          )
          .returning({
            userId: s.emailChangeRequests.userId,
            email: s.emailChangeRequests.email,
          })
        if (!request) return undefined

        const [row] = await tx
          .update(s.users)
          .set({
            email: request.email,
            emailVerifiedAt: at,
            updatedAt: at,
          })
          .where(and(eq(s.users.id, request.userId), eq(s.users.status, 'ACTIVE')))
          .returning()
        if (!row) return undefined

        await tx
          .update(s.authSessions)
          .set({ revokedAt: at, revokedReason: 'email_changed' })
          .where(and(eq(s.authSessions.userId, row.id), isNull(s.authSessions.revokedAt)))
        return toUser(row)
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw new EmailTakenError()
      throw error
    }
  }

  async changePassword(
    userId: string,
    passwordHash: string,
    at: string,
    exceptSessionId: string,
  ): Promise<AuthUser | undefined> {
    return this.db.transaction(async (tx) => {
      const [user] = await tx
        .select()
        .from(s.users)
        .where(and(eq(s.users.id, userId), eq(s.users.status, 'ACTIVE')))
        .limit(1)
      if (!user) return undefined

      await tx
        .update(s.passwordCredentials)
        .set({ passwordHash, updatedAt: at })
        .where(eq(s.passwordCredentials.userId, userId))
      await tx.update(s.users).set({ updatedAt: at }).where(eq(s.users.id, userId))
      await tx
        .update(s.authSessions)
        .set({ revokedAt: at, revokedReason: 'password_changed' })
        .where(
          and(
            eq(s.authSessions.userId, userId),
            ne(s.authSessions.id, exceptSessionId),
            isNull(s.authSessions.revokedAt),
          ),
        )
      return toUser({ ...user, updatedAt: at })
    })
  }

  async replaceEmailVerification(
    record: AuthTokenRecord,
    invalidatedAt: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(s.emailVerifications)
        .set({ usedAt: invalidatedAt })
        .where(
          and(
            eq(s.emailVerifications.userId, record.userId),
            isNull(s.emailVerifications.usedAt),
          ),
        )
      await tx.insert(s.emailVerifications).values(record)
    })
  }

  async verifyEmailWithToken(tokenHash: string, at: string): Promise<AuthUser | undefined> {
    return this.db.transaction(async (tx) => {
      const [token] = await tx
        .update(s.emailVerifications)
        .set({ usedAt: at })
        .where(
          and(
            eq(s.emailVerifications.tokenHash, tokenHash),
            isNull(s.emailVerifications.usedAt),
            gt(s.emailVerifications.expiresAt, at),
          ),
        )
        .returning({ userId: s.emailVerifications.userId })
      if (!token) return undefined

      const [row] = await tx
        .update(s.users)
        .set({ emailVerifiedAt: at, updatedAt: at })
        .where(and(eq(s.users.id, token.userId), eq(s.users.status, 'ACTIVE')))
        .returning()
      return row ? toUser(row) : undefined
    })
  }

  async replacePasswordReset(record: AuthTokenRecord, invalidatedAt: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(s.passwordResets)
        .set({ usedAt: invalidatedAt })
        .where(and(eq(s.passwordResets.userId, record.userId), isNull(s.passwordResets.usedAt)))
      await tx.insert(s.passwordResets).values(record)
    })
  }

  async resetPasswordWithToken(
    tokenHash: string,
    passwordHash: string,
    at: string,
  ): Promise<AuthUser | undefined> {
    return this.db.transaction(async (tx) => {
      const [token] = await tx
        .update(s.passwordResets)
        .set({ usedAt: at })
        .where(
          and(
            eq(s.passwordResets.tokenHash, tokenHash),
            isNull(s.passwordResets.usedAt),
            gt(s.passwordResets.expiresAt, at),
          ),
        )
        .returning({ userId: s.passwordResets.userId })
      if (!token) return undefined

      const [user] = await tx
        .select()
        .from(s.users)
        .where(and(eq(s.users.id, token.userId), eq(s.users.status, 'ACTIVE')))
        .limit(1)
      if (!user) return undefined

      await tx
        .update(s.passwordCredentials)
        .set({ passwordHash, updatedAt: at })
        .where(eq(s.passwordCredentials.userId, user.id))
      await tx.update(s.users).set({ updatedAt: at }).where(eq(s.users.id, user.id))
      await tx
        .update(s.authSessions)
        .set({ revokedAt: at, revokedReason: 'password_reset' })
        .where(and(eq(s.authSessions.userId, user.id), isNull(s.authSessions.revokedAt)))
      return toUser({ ...user, updatedAt: at })
    })
  }

  async insertSession(session: StoredSession): Promise<void> {
    await this.db.insert(s.authSessions).values(session)
  }

  async getSession(sessionId: string): Promise<StoredSession | undefined> {
    const [row] = await this.db
      .select()
      .from(s.authSessions)
      .where(eq(s.authSessions.id, sessionId))
      .limit(1)
    return row ? toSession(row) : undefined
  }

  async listSessions(userId: string): Promise<StoredSession[]> {
    const rows = await this.db
      .select()
      .from(s.authSessions)
      .where(eq(s.authSessions.userId, userId))
      .orderBy(desc(s.authSessions.lastUsedAt))
    return rows.map(toSession)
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

  async revokeUserSessions(
    userId: string,
    at: string,
    reason: string,
    exceptSessionId?: string,
  ): Promise<void> {
    const where = exceptSessionId
      ? and(
          eq(s.authSessions.userId, userId),
          ne(s.authSessions.id, exceptSessionId),
          isNull(s.authSessions.revokedAt),
        )
      : and(eq(s.authSessions.userId, userId), isNull(s.authSessions.revokedAt))
    await this.db.update(s.authSessions).set({ revokedAt: at, revokedReason: reason }).where(where)
  }

  async disableUser(userId: string, at: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const users = await tx
        .update(s.users)
        .set({ status: 'BLOCKED', disabledAt: at, updatedAt: at })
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

  async appendAuthAudit(event: AuthAuditEvent): Promise<void> {
    await this.db.insert(s.auditLog).values({
      id: event.id,
      workspaceId: null,
      actorId: event.actorId,
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      ipHash: event.ipHash,
      requestId: event.requestId,
      at: event.at,
      details: event.details,
    })
  }

  async listAuthAudit(userId?: string, limit = 100): Promise<AuthAuditEvent[]> {
    const identityScope = userId
      ? and(
          isNull(s.auditLog.workspaceId),
          or(
            eq(s.auditLog.actorId, userId),
            and(eq(s.auditLog.targetType, 'user'), eq(s.auditLog.targetId, userId)),
          ),
        )
      : isNull(s.auditLog.workspaceId)
    const rows = await this.db
      .select()
      .from(s.auditLog)
      .where(identityScope)
      .orderBy(desc(s.auditLog.at))
      .limit(Math.max(1, Math.min(limit, 200)))
    return rows.map((row) => ({
      id: row.id,
      actorId: row.actorId,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      at: iso(row.at),
      ipHash: row.ipHash,
      requestId: row.requestId,
      details: row.details as Record<string, unknown>,
    }))
  }
}
