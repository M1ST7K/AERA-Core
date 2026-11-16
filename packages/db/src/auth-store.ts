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
} from '@aera/auth'
import { and, desc, eq, gt, isNull, type SQL } from 'drizzle-orm'
import {
  authSessionMetadata,
  emailVerificationState,
  passwordResetState,
  registrationLegalConsents,
  userSecuritySettings,
  userTwoFactor,
} from './auth-schema'
import { insertRegistrationTrialGrant } from './grant-registration-trial'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function toUser(row: typeof s.users.$inferSelect, emailVerifiedAt: string | null): AuthUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    createdAt: iso(row.createdAt),
    emailVerifiedAt: isoOrNull(emailVerifiedAt),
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

function toLegalConsent(row: typeof registrationLegalConsents.$inferSelect): StoredLegalConsent {
  return { ...row, acceptedAt: iso(row.acceptedAt) }
}

function isUniqueViolation(error: unknown): boolean {
  for (
    let current: unknown = error;
    current && typeof current === 'object';
    current = (current as { cause?: unknown }).cause
  ) {
    if ((current as { code?: unknown }).code === '23505') return true
  }
  return false
}

/** Production identity and session persistence; survives API restarts and scales across instances. */
export class DrizzleAuthStore implements AuthStore {
  constructor(private readonly db: AeraDatabase) {}

  async createPasswordUser(
    user: AuthUser,
    passwordHash: string,
    legalConsent?: StoredLegalConsent,
  ): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(s.users).values({
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          createdAt: user.createdAt,
          disabledAt: user.disabledAt ?? null,
        })
        await tx.insert(s.passwordCredentials).values({ userId: user.id, passwordHash })
        await tx.insert(emailVerificationState).values({
          userId: user.id,
          verifiedAt: user.emailVerifiedAt ?? null,
        })
        if (legalConsent) await tx.insert(registrationLegalConsents).values(legalConsent)
        await insertRegistrationTrialGrant(tx as unknown as AeraDatabase, {
          userId: user.id,
          displayName: user.displayName,
          startedAt: user.createdAt,
        })
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw new EmailTakenError()
      throw error
    }
  }

  async ensureUser(user: AuthUser): Promise<void> {
    await this.db
      .insert(s.users)
      .values({
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        createdAt: user.createdAt,
        disabledAt: user.disabledAt ?? null,
      })
      .onConflictDoNothing()
    await this.db
      .insert(emailVerificationState)
      .values({ userId: user.id, verifiedAt: user.emailVerifiedAt ?? null })
      .onConflictDoNothing()
  }

  private async userFromRow(row: typeof s.users.$inferSelect): Promise<AuthUser> {
    const [state] = await this.db
      .select({ verifiedAt: emailVerificationState.verifiedAt })
      .from(emailVerificationState)
      .where(eq(emailVerificationState.userId, row.id))
      .limit(1)
    return toUser(row, state?.verifiedAt ?? null)
  }

  async findUserByEmail(email: string): Promise<AuthUser | undefined> {
    const [row] = await this.db.select().from(s.users).where(eq(s.users.email, email)).limit(1)
    return row ? this.userFromRow(row) : undefined
  }

  async getUser(userId: string): Promise<AuthUser | undefined> {
    const [row] = await this.db.select().from(s.users).where(eq(s.users.id, userId)).limit(1)
    return row ? this.userFromRow(row) : undefined
  }

  async getPasswordHash(userId: string): Promise<string | undefined> {
    const [row] = await this.db
      .select({ hash: s.passwordCredentials.passwordHash })
      .from(s.passwordCredentials)
      .where(eq(s.passwordCredentials.userId, userId))
      .limit(1)
    return row?.hash
  }

  async listLegalConsents(userId: string): Promise<StoredLegalConsent[]> {
    const rows = await this.db
      .select()
      .from(registrationLegalConsents)
      .where(eq(registrationLegalConsents.userId, userId))
      .orderBy(registrationLegalConsents.acceptedAt)
    return rows.map(toLegalConsent)
  }

  async putEmailVerificationChallenge(challenge: EmailVerificationChallenge): Promise<void> {
    await this.db
      .insert(emailVerificationState)
      .values({
        userId: challenge.userId,
        tokenHash: challenge.tokenHash,
        challengeCreatedAt: challenge.createdAt,
        expiresAt: challenge.expiresAt,
      })
      .onConflictDoUpdate({
        target: emailVerificationState.userId,
        set: {
          tokenHash: challenge.tokenHash,
          challengeCreatedAt: challenge.createdAt,
          expiresAt: challenge.expiresAt,
        },
      })
  }

  async getEmailVerificationChallenge(
    userId: string,
  ): Promise<EmailVerificationChallenge | undefined> {
    const [row] = await this.db
      .select()
      .from(emailVerificationState)
      .where(eq(emailVerificationState.userId, userId))
      .limit(1)
    if (!row?.tokenHash || !row.challengeCreatedAt || !row.expiresAt) return undefined
    return {
      userId: row.userId,
      tokenHash: row.tokenHash,
      createdAt: iso(row.challengeCreatedAt),
      expiresAt: iso(row.expiresAt),
    }
  }

  async consumeEmailVerificationChallenge(
    tokenHash: string,
    at: string,
  ): Promise<AuthUser | undefined> {
    // Verify and invalidate pre-verification sessions in the SAME transaction.
    // A two-step service-level revoke leaves a window where old tokens can be used
    // after verifiedAt becomes visible on a different API instance.
    const userId = await this.db.transaction(async (tx) => {
      const [challenge] = await tx
        .select({ userId: emailVerificationState.userId })
        .from(emailVerificationState)
        .where(and(
          eq(emailVerificationState.tokenHash, tokenHash),
          gt(emailVerificationState.expiresAt, at),
          isNull(emailVerificationState.verifiedAt),
        ))
        .limit(1)
      if (!challenge) return undefined
      const [user] = await tx
        .select({ disabledAt: s.users.disabledAt })
        .from(s.users)
        .where(eq(s.users.id, challenge.userId))
        .limit(1)
      if (!user || user.disabledAt) return undefined
      const rows = await tx
        .update(emailVerificationState)
        .set({ verifiedAt: at, tokenHash: null, challengeCreatedAt: null, expiresAt: null })
        .where(and(
          eq(emailVerificationState.userId, challenge.userId),
          eq(emailVerificationState.tokenHash, tokenHash),
          gt(emailVerificationState.expiresAt, at),
          isNull(emailVerificationState.verifiedAt),
        ))
        .returning({ userId: emailVerificationState.userId })
      if (rows.length !== 1) return undefined
      await tx
        .update(s.authSessions)
        .set({ revokedAt: at, revokedReason: 'email_verified' })
        .where(and(eq(s.authSessions.userId, challenge.userId), isNull(s.authSessions.revokedAt)))
      return challenge.userId
    })
    return userId ? this.getUser(userId) : undefined
  }

  async putPasswordResetChallenge(challenge: PasswordResetChallenge): Promise<void> {
    await this.db
      .insert(passwordResetState)
      .values({
        userId: challenge.userId,
        tokenHash: challenge.tokenHash,
        challengeCreatedAt: challenge.createdAt,
        expiresAt: challenge.expiresAt,
      })
      .onConflictDoUpdate({
        target: passwordResetState.userId,
        set: {
          tokenHash: challenge.tokenHash,
          challengeCreatedAt: challenge.createdAt,
          expiresAt: challenge.expiresAt,
        },
      })
  }

  async resetPasswordWithChallenge(
    tokenHash: string,
    passwordHash: string,
    at: string,
  ): Promise<AuthUser | undefined> {
    const userId = await this.db.transaction(async (tx) => {
      const [challenge] = await tx
        .select({ userId: passwordResetState.userId })
        .from(passwordResetState)
        .where(
          and(eq(passwordResetState.tokenHash, tokenHash), gt(passwordResetState.expiresAt, at)),
        )
        .limit(1)
      if (!challenge) return undefined

      const credentials = await tx
        .update(s.passwordCredentials)
        .set({ passwordHash })
        .where(eq(s.passwordCredentials.userId, challenge.userId))
        .returning({ userId: s.passwordCredentials.userId })
      if (credentials.length !== 1) return undefined

      await tx.delete(passwordResetState).where(eq(passwordResetState.userId, challenge.userId))
      await tx
        .update(s.authSessions)
        .set({ revokedAt: at, revokedReason: 'password_reset' })
        .where(and(eq(s.authSessions.userId, challenge.userId), isNull(s.authSessions.revokedAt)))
      return challenge.userId
    })
    return userId ? this.getUser(userId) : undefined
  }

  async insertSession(session: StoredSession): Promise<void> {
    const { deviceId, userAgent, ...baseSession } = session
    await this.db.transaction(async (tx) => {
      await tx.insert(s.authSessions).values(baseSession)
      if (deviceId && userAgent)
        await tx.insert(authSessionMetadata).values({
          sessionId: session.id,
          deviceId,
          userAgent,
        })
    })
  }

  private async findBy(condition: SQL) {
    const [row] = await this.db.select().from(s.authSessions).where(condition).limit(1)
    return row ? toSession(row) : undefined
  }

  private async withMetadata(session: StoredSession): Promise<StoredSession> {
    const [metadata] = await this.db
      .select()
      .from(authSessionMetadata)
      .where(eq(authSessionMetadata.sessionId, session.id))
      .limit(1)
    return metadata
      ? { ...session, deviceId: metadata.deviceId, userAgent: metadata.userAgent }
      : session
  }

  async getSession(sessionId: string): Promise<StoredSession | undefined> {
    const session = await this.findBy(eq(s.authSessions.id, sessionId))
    return session ? this.withMetadata(session) : undefined
  }

  async listSessions(userId: string): Promise<StoredSession[]> {
    const rows = await this.db
      .select()
      .from(s.authSessions)
      .where(eq(s.authSessions.userId, userId))
      .orderBy(desc(s.authSessions.lastUsedAt))
    return Promise.all(rows.map((row) => this.withMetadata(toSession(row))))
  }

  /**
   * Access authorization MUST receive the original trusted device binding.
   * Prior to PIN auth, this path returned only auth_sessions and silently dropped
   * auth_session_metadata, allowing every persisted PIN lock to be bypassed.
   * A single left join reads both atomically without doubling authorization queries.
   */
  async findSessionByAccessHash(accessHash: string): Promise<StoredSession | undefined> {
    const [row] = await this.db
      .select({ session: s.authSessions, metadata: authSessionMetadata })
      .from(s.authSessions)
      .leftJoin(authSessionMetadata, eq(authSessionMetadata.sessionId, s.authSessions.id))
      .where(eq(s.authSessions.accessHash, accessHash))
      .limit(1)
    if (!row) return undefined
    const session = toSession(row.session)
    return row.metadata
      ? { ...session, deviceId: row.metadata.deviceId, userAgent: row.metadata.userAgent }
      : session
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
        .update(emailVerificationState)
        .set({ tokenHash: null, challengeCreatedAt: null, expiresAt: null })
        .where(eq(emailVerificationState.userId, userId))
      await tx.delete(passwordResetState).where(eq(passwordResetState.userId, userId))
      await tx
        .update(s.authSessions)
        .set({ revokedAt: at, revokedReason: 'account_disabled' })
        .where(and(eq(s.authSessions.userId, userId), isNull(s.authSessions.revokedAt)))
      return true
    })
  }
}

export class DrizzleSecuritySettingsStore implements SecuritySettingsStore {
  constructor(private readonly db: AeraDatabase) {}

  async getSecuritySettings(userId: string): Promise<SecuritySettings> {
    const [row] = await this.db
      .select()
      .from(userSecuritySettings)
      .where(eq(userSecuritySettings.userId, userId))
      .limit(1)
    return row ? { loginAlerts: row.loginAlerts } : { ...DEFAULT_SECURITY_SETTINGS }
  }

  async updateSecuritySettings(
    userId: string,
    patch: Partial<SecuritySettings>,
    at: string,
  ): Promise<SecuritySettings> {
    const next = { ...(await this.getSecuritySettings(userId)), ...patch }
    await this.db
      .insert(userSecuritySettings)
      .values({ userId, loginAlerts: next.loginAlerts, updatedAt: at })
      .onConflictDoUpdate({
        target: userSecuritySettings.userId,
        set: { loginAlerts: next.loginAlerts, updatedAt: at },
      })
    return next
  }
}

export class DrizzleTwoFactorStore implements TwoFactorStore {
  constructor(private readonly db: AeraDatabase) {}

  async getTwoFactor(userId: string): Promise<StoredTwoFactor | undefined> {
    const [row] = await this.db
      .select()
      .from(userTwoFactor)
      .where(eq(userTwoFactor.userId, userId))
      .limit(1)
    if (!row) return undefined
    return {
      userId: row.userId,
      secret: { iv: row.secretIv, tag: row.secretTag, ciphertext: row.secretCiphertext },
      enabledAt: row.enabledAt ? new Date(row.enabledAt).toISOString() : null,
      lastUsedStep: row.lastUsedStep,
      recoveryCodeHashes: row.recoveryCodeHashes,
      updatedAt: new Date(row.updatedAt).toISOString(),
    }
  }

  async saveTwoFactor(row: StoredTwoFactor): Promise<void> {
    const values = {
      secretIv: row.secret.iv,
      secretTag: row.secret.tag,
      secretCiphertext: row.secret.ciphertext,
      enabledAt: row.enabledAt,
      lastUsedStep: row.lastUsedStep,
      recoveryCodeHashes: row.recoveryCodeHashes,
      updatedAt: row.updatedAt,
    }
    await this.db
      .insert(userTwoFactor)
      .values({ userId: row.userId, ...values })
      .onConflictDoUpdate({ target: userTwoFactor.userId, set: values })
  }

  async deleteTwoFactor(userId: string): Promise<void> {
    await this.db.delete(userTwoFactor).where(eq(userTwoFactor.userId, userId))
  }
}
