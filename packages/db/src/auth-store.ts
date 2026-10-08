import {
  EmailTakenError,
  type AuthStore,
  type AuthUser,
  type EmailVerificationChallenge,
  type PhoneVerificationChallenge,
  type RegistrationLegalAcceptance,
  type SessionRotation,
  type StoredSession,
} from '@aera/auth'
import { and, eq, gt, isNull, lte, or, type SQL } from 'drizzle-orm'
import { emailVerificationState, phoneVerificationState } from './auth-schema'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

type PhoneState =
  | {
      phoneNumber: string
      verifiedAt: string | null
      registrationTermsVersion: string | null
      registrationPrivacyPolicyVersion: string | null
      registrationLegalAcceptedAt: string | null
    }
  | undefined

function legalAcceptance(phone: PhoneState): RegistrationLegalAcceptance | null {
  if (
    !phone?.registrationTermsVersion ||
    !phone.registrationPrivacyPolicyVersion ||
    !phone.registrationLegalAcceptedAt
  )
    return null
  return {
    termsVersion: phone.registrationTermsVersion,
    privacyPolicyVersion: phone.registrationPrivacyPolicyVersion,
    acceptedAt: iso(phone.registrationLegalAcceptedAt),
  }
}

function toUser(
  row: typeof s.users.$inferSelect,
  emailVerifiedAt: string | null,
  phone: PhoneState,
): AuthUser {
  return {
    id: row.id,
    email: row.email,
    phone: phone?.phoneNumber ?? null,
    displayName: row.displayName,
    createdAt: iso(row.createdAt),
    registrationLegalAcceptance: legalAcceptance(phone),
    emailVerifiedAt: isoOrNull(emailVerifiedAt),
    phoneVerifiedAt: isoOrNull(phone?.verifiedAt ?? null),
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

  async createPasswordUser(user: AuthUser, passwordHash: string): Promise<void> {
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
        if (user.phone) {
          await tx.insert(phoneVerificationState).values({
            userId: user.id,
            phoneNumber: user.phone,
            verifiedAt: user.phoneVerifiedAt ?? null,
            registrationTermsVersion: user.registrationLegalAcceptance?.termsVersion ?? null,
            registrationPrivacyPolicyVersion:
              user.registrationLegalAcceptance?.privacyPolicyVersion ?? null,
            registrationLegalAcceptedAt: user.registrationLegalAcceptance?.acceptedAt ?? null,
          })
        }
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
    if (user.phone) {
      await this.db
        .insert(phoneVerificationState)
        .values({
          userId: user.id,
          phoneNumber: user.phone,
          verifiedAt: user.phoneVerifiedAt ?? null,
          registrationTermsVersion: user.registrationLegalAcceptance?.termsVersion ?? null,
          registrationPrivacyPolicyVersion:
            user.registrationLegalAcceptance?.privacyPolicyVersion ?? null,
          registrationLegalAcceptedAt: user.registrationLegalAcceptance?.acceptedAt ?? null,
        })
        .onConflictDoNothing()
    }
  }

  private async userFromRow(row: typeof s.users.$inferSelect): Promise<AuthUser> {
    const [[emailState], [phoneState]] = await Promise.all([
      this.db
        .select({ verifiedAt: emailVerificationState.verifiedAt })
        .from(emailVerificationState)
        .where(eq(emailVerificationState.userId, row.id))
        .limit(1),
      this.db
        .select({
          phoneNumber: phoneVerificationState.phoneNumber,
          verifiedAt: phoneVerificationState.verifiedAt,
          registrationTermsVersion: phoneVerificationState.registrationTermsVersion,
          registrationPrivacyPolicyVersion: phoneVerificationState.registrationPrivacyPolicyVersion,
          registrationLegalAcceptedAt: phoneVerificationState.registrationLegalAcceptedAt,
        })
        .from(phoneVerificationState)
        .where(eq(phoneVerificationState.userId, row.id))
        .limit(1),
    ])
    return toUser(row, emailState?.verifiedAt ?? null, phoneState)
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

  async recordRegistrationLegalAcceptance(
    userId: string,
    acceptance: RegistrationLegalAcceptance,
  ): Promise<boolean> {
    const rows = await this.db
      .update(phoneVerificationState)
      .set({
        registrationTermsVersion: acceptance.termsVersion,
        registrationPrivacyPolicyVersion: acceptance.privacyPolicyVersion,
        registrationLegalAcceptedAt: acceptance.acceptedAt,
      })
      .where(
        and(
          eq(phoneVerificationState.userId, userId),
          isNull(phoneVerificationState.registrationLegalAcceptedAt),
        ),
      )
      .returning({ userId: phoneVerificationState.userId })
    if (rows.length === 1) return true

    const [existing] = await this.db
      .select({ acceptedAt: phoneVerificationState.registrationLegalAcceptedAt })
      .from(phoneVerificationState)
      .where(eq(phoneVerificationState.userId, userId))
      .limit(1)
    return Boolean(existing?.acceptedAt)
  }

  async replacePendingPhone(userId: string, phone: string): Promise<AuthUser | undefined> {
    const rows = await this.db
      .update(phoneVerificationState)
      .set({ phoneNumber: phone, requestId: null, challengeCreatedAt: null, expiresAt: null })
      .where(
        and(
          eq(phoneVerificationState.userId, userId),
          isNull(phoneVerificationState.verifiedAt),
        ),
      )
      .returning({ userId: phoneVerificationState.userId })
    if (rows.length !== 1) return undefined
    return this.getUser(userId)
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
    const rows = await this.db
      .update(emailVerificationState)
      .set({ verifiedAt: at, tokenHash: null, challengeCreatedAt: null, expiresAt: null })
      .where(
        and(
          eq(emailVerificationState.tokenHash, tokenHash),
          gt(emailVerificationState.expiresAt, at),
        ),
      )
      .returning({ userId: emailVerificationState.userId })
    if (rows.length !== 1) return undefined
    return this.getUser(rows[0]!.userId)
  }

  async putPhoneVerificationChallenge(challenge: PhoneVerificationChallenge): Promise<boolean> {
    const rows = await this.db
      .update(phoneVerificationState)
      .set({
        requestId: challenge.requestId,
        challengeCreatedAt: challenge.createdAt,
        expiresAt: challenge.expiresAt,
      })
      .where(
        and(
          eq(phoneVerificationState.userId, challenge.userId),
          isNull(phoneVerificationState.verifiedAt),
        ),
      )
      .returning({ userId: phoneVerificationState.userId })
    return rows.length === 1
  }

  async getPhoneVerificationChallenge(
    userId: string,
  ): Promise<PhoneVerificationChallenge | undefined> {
    const [row] = await this.db
      .select()
      .from(phoneVerificationState)
      .where(eq(phoneVerificationState.userId, userId))
      .limit(1)
    if (!row?.requestId || !row.challengeCreatedAt || !row.expiresAt) return undefined
    return {
      userId: row.userId,
      requestId: row.requestId,
      createdAt: iso(row.challengeCreatedAt),
      expiresAt: iso(row.expiresAt),
    }
  }

  async claimPhoneVerificationResend(
    userId: string,
    at: string,
    notAfter: string,
  ): Promise<boolean> {
    const rows = await this.db
      .update(phoneVerificationState)
      .set({ challengeCreatedAt: at })
      .where(
        and(
          eq(phoneVerificationState.userId, userId),
          isNull(phoneVerificationState.verifiedAt),
          or(
            isNull(phoneVerificationState.challengeCreatedAt),
            lte(phoneVerificationState.challengeCreatedAt, notAfter),
          ),
        ),
      )
      .returning({ userId: phoneVerificationState.userId })
    return rows.length === 1
  }

  async consumePhoneVerificationChallenge(
    requestId: string,
    at: string,
  ): Promise<AuthUser | undefined> {
    try {
      const rows = await this.db
        .update(phoneVerificationState)
        .set({ verifiedAt: at, requestId: null, challengeCreatedAt: null, expiresAt: null })
        .where(
          and(
            eq(phoneVerificationState.requestId, requestId),
            gt(phoneVerificationState.expiresAt, at),
          ),
        )
        .returning({ userId: phoneVerificationState.userId })
      if (rows.length !== 1) return undefined
      return this.getUser(rows[0]!.userId)
    } catch (error) {
      // Only one account may own a verified phone. Pending registrations intentionally do not
      // reserve the number, so a competing verification loses atomically at this unique index.
      if (isUniqueViolation(error)) return undefined
      throw error
    }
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
        .update(emailVerificationState)
        .set({ tokenHash: null, challengeCreatedAt: null, expiresAt: null })
        .where(eq(emailVerificationState.userId, userId))
      await tx
        .update(phoneVerificationState)
        .set({ requestId: null, challengeCreatedAt: null, expiresAt: null })
        .where(eq(phoneVerificationState.userId, userId))
      await tx
        .update(s.authSessions)
        .set({ revokedAt: at, revokedReason: 'account_disabled' })
        .where(and(eq(s.authSessions.userId, userId), isNull(s.authSessions.revokedAt)))
      return true
    })
  }
}
