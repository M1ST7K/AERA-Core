import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm'
import { passkeyChallenges, quickAccessDevices, quickAccessSessionLocks, userPasskeys } from './auth-schema'
import type { AeraDatabase } from './store'

export type QuickDevice = {
  userId: string
  deviceHash: string
  pinHash: string
  failedAttempts: number
  createdAt: string
  updatedAt: string
  revokedAt: string | null
}

export type QuickSessionLock = {
  sessionId: string
  userId: string
  deviceHash: string
  activeAt: string
  lockedAt: string | null
  passwordVerifiedAt: string | null
}

export type PasskeyCredential = {
  id: string
  userId: string
  publicKey: string
  counter: number
  transports: string[]
  name: string
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
}

export type PasskeyChallenge = {
  id: string
  challenge: string
  kind: 'registration' | 'authentication'
  userId: string | null
  sessionId: string | null
  createdAt: string
  expiresAt: string
  consumedAt: string | null
}

/** All mutations affecting rate limits, replay and lock state are atomic in production. */
export interface QuickAccessStore {
  device(userId: string, deviceHash: string): Promise<QuickDevice | undefined>
  saveDevice(userId: string, deviceHash: string, pinHash: string, at: string, allowReset: boolean): Promise<boolean>
  claimPinAttempt(userId: string, deviceHash: string, at: string): Promise<QuickDevice | undefined>
  clearPinAttempts(userId: string, deviceHash: string, at: string): Promise<void>
  revokeDevice(userId: string, deviceHash: string, at: string): Promise<boolean>
  session(sessionId: string): Promise<QuickSessionLock | undefined>
  touchSession(sessionId: string, userId: string, deviceHash: string, at: string): Promise<boolean>
  unlockSession(sessionId: string, userId: string, deviceHash: string, at: string): Promise<void>
  recordPasswordLogin(sessionId: string, userId: string, deviceHash: string, at: string): Promise<void>
  lockSession(sessionId: string, userId: string, deviceHash: string, at: string): Promise<void>
  passkeys(userId: string): Promise<PasskeyCredential[]>
  passkey(id: string): Promise<PasskeyCredential | undefined>
  createPasskey(key: PasskeyCredential): Promise<boolean>
  advancePasskeyCounter(id: string, previous: number, next: number, at: string): Promise<boolean>
  revokePasskey(userId: string, id: string, at: string): Promise<boolean>
  putChallenge(challenge: PasskeyChallenge): Promise<void>
  claimChallenge(id: string, kind: PasskeyChallenge['kind'], at: string): Promise<PasskeyChallenge | undefined>
}

const iso = (value: string): string => new Date(value).toISOString()
const optionalIso = (value: string | null): string | null => value ? iso(value) : null

function deviceFromRow(row: typeof quickAccessDevices.$inferSelect): QuickDevice {
  return { ...row, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), revokedAt: optionalIso(row.revokedAt) }
}

function lockFromRow(row: typeof quickAccessSessionLocks.$inferSelect): QuickSessionLock {
  return { ...row, activeAt: iso(row.activeAt), lockedAt: optionalIso(row.lockedAt), passwordVerifiedAt: optionalIso(row.passwordVerifiedAt) }
}

function passkeyFromRow(row: typeof userPasskeys.$inferSelect): PasskeyCredential {
  return { ...row, createdAt: iso(row.createdAt), lastUsedAt: optionalIso(row.lastUsedAt), revokedAt: optionalIso(row.revokedAt) }
}

function challengeFromRow(row: typeof passkeyChallenges.$inferSelect): PasskeyChallenge {
  return {
    ...row,
    kind: row.kind as PasskeyChallenge['kind'],
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
    consumedAt: optionalIso(row.consumedAt),
  }
}

export class DrizzleQuickAccessStore implements QuickAccessStore {
  constructor(private readonly db: AeraDatabase) {}

  async device(userId: string, deviceHash: string) {
    const [row] = await this.db.select().from(quickAccessDevices)
      .where(and(eq(quickAccessDevices.userId, userId), eq(quickAccessDevices.deviceHash, deviceHash)))
      .limit(1)
    return row ? deviceFromRow(row) : undefined
  }

  async saveDevice(userId: string, deviceHash: string, pinHash: string, at: string, allowReset: boolean): Promise<boolean> {
    const insertion = this.db.insert(quickAccessDevices)
      .values({ userId, deviceHash, pinHash, failedAttempts: 0, createdAt: at, updatedAt: at, revokedAt: null })
    // First enrollment is create-only. A bearer session can never overwrite an existing
    // PIN or reset five failures unless this very session passed full password + TOTP.
    const rows = allowReset
      ? await insertion.onConflictDoUpdate({
          target: [quickAccessDevices.userId, quickAccessDevices.deviceHash],
          set: { pinHash, failedAttempts: 0, revokedAt: null, updatedAt: at },
        }).returning({ deviceHash: quickAccessDevices.deviceHash })
      : await insertion.onConflictDoNothing().returning({ deviceHash: quickAccessDevices.deviceHash })
    return rows.length === 1
  }

  /** Claim a guess BEFORE running scrypt; a database CAS caps guesses across all API replicas. */
  async claimPinAttempt(userId: string, deviceHash: string, at: string) {
    const [row] = await this.db.update(quickAccessDevices)
      .set({ failedAttempts: sql`${quickAccessDevices.failedAttempts} + 1`, updatedAt: at })
      .where(and(
        eq(quickAccessDevices.userId, userId),
        eq(quickAccessDevices.deviceHash, deviceHash),
        isNull(quickAccessDevices.revokedAt),
        lt(quickAccessDevices.failedAttempts, 5),
      )).returning()
    return row ? deviceFromRow(row) : undefined
  }

  async clearPinAttempts(userId: string, deviceHash: string, at: string) {
    await this.db.update(quickAccessDevices)
      .set({ failedAttempts: 0, updatedAt: at })
      .where(and(eq(quickAccessDevices.userId, userId), eq(quickAccessDevices.deviceHash, deviceHash), isNull(quickAccessDevices.revokedAt)))
  }

  async revokeDevice(userId: string, deviceHash: string, at: string) {
    const rows = await this.db.update(quickAccessDevices)
      .set({ revokedAt: at, updatedAt: at })
      .where(and(eq(quickAccessDevices.userId, userId), eq(quickAccessDevices.deviceHash, deviceHash), isNull(quickAccessDevices.revokedAt)))
      .returning({ deviceHash: quickAccessDevices.deviceHash })
    return rows.length === 1
  }

  async session(sessionId: string) {
    const [row] = await this.db.select().from(quickAccessSessionLocks)
      .where(eq(quickAccessSessionLocks.sessionId, sessionId)).limit(1)
    return row ? lockFromRow(row) : undefined
  }

  /** A background heartbeat MUST NEVER clear a previously imposed lock. */
  async touchSession(sessionId: string, userId: string, deviceHash: string, at: string): Promise<boolean> {
    const rows = await this.db.insert(quickAccessSessionLocks)
      .values({ sessionId, userId, deviceHash, activeAt: at, lockedAt: null })
      .onConflictDoUpdate({
        target: quickAccessSessionLocks.sessionId,
        set: { activeAt: sql`greatest(${quickAccessSessionLocks.activeAt}, ${at}::timestamptz)` },
        setWhere: sql`${quickAccessSessionLocks.userId} = ${userId}
          and ${quickAccessSessionLocks.deviceHash} = ${deviceHash}
          and ${quickAccessSessionLocks.lockedAt} is null`,
      }).returning({ sessionId: quickAccessSessionLocks.sessionId })
    return rows.length === 1
  }

  /** Durable evidence only the completed password (+ enabled TOTP) login path sets. */
  async recordPasswordLogin(sessionId: string, userId: string, deviceHash: string, at: string) {
    const rows = await this.db.insert(quickAccessSessionLocks)
      .values({ sessionId, userId, deviceHash, activeAt: at, lockedAt: null, passwordVerifiedAt: at })
      .onConflictDoUpdate({
        target: quickAccessSessionLocks.sessionId,
        set: { activeAt: at, lockedAt: null, passwordVerifiedAt: at },
        setWhere: sql`${quickAccessSessionLocks.userId} = ${userId} and ${quickAccessSessionLocks.deviceHash} = ${deviceHash}`,
      }).returning({ sessionId: quickAccessSessionLocks.sessionId })
    if (rows.length !== 1) throw new Error('QUICK_SESSION_BINDING_MISMATCH')
  }

  /** Only called after verifying the PIN or WebAuthn signature, never on idle heartbeats. */
  async unlockSession(sessionId: string, userId: string, deviceHash: string, at: string): Promise<void> {
    const rows = await this.db.insert(quickAccessSessionLocks)
      .values({ sessionId, userId, deviceHash, activeAt: at, lockedAt: null })
      .onConflictDoUpdate({
        target: quickAccessSessionLocks.sessionId,
        set: { activeAt: at, lockedAt: null },
        setWhere: sql`${quickAccessSessionLocks.userId} = ${userId}
          and ${quickAccessSessionLocks.deviceHash} = ${deviceHash}`,
      }).returning({ sessionId: quickAccessSessionLocks.sessionId })
    if (rows.length !== 1) throw new Error('QUICK_SESSION_BINDING_MISMATCH')
  }

  async lockSession(sessionId: string, userId: string, deviceHash: string, at: string) {
    await this.db.insert(quickAccessSessionLocks)
      .values({ sessionId, userId, deviceHash, activeAt: at, lockedAt: at })
      .onConflictDoUpdate({
        target: quickAccessSessionLocks.sessionId,
        set: { lockedAt: at },
        setWhere: sql`${quickAccessSessionLocks.userId} = ${userId} and ${quickAccessSessionLocks.deviceHash} = ${deviceHash}`,
      })
  }

  async passkeys(userId: string) {
    const rows = await this.db.select().from(userPasskeys)
      .where(and(eq(userPasskeys.userId, userId), isNull(userPasskeys.revokedAt)))
    return rows.map(passkeyFromRow)
  }

  async passkey(id: string) {
    const [row] = await this.db.select().from(userPasskeys)
      .where(and(eq(userPasskeys.id, id), isNull(userPasskeys.revokedAt))).limit(1)
    return row ? passkeyFromRow(row) : undefined
  }

  async createPasskey(key: PasskeyCredential) {
    const rows = await this.db.insert(userPasskeys).values(key)
      .onConflictDoNothing().returning({ id: userPasskeys.id })
    return rows.length === 1
  }

  async advancePasskeyCounter(id: string, previous: number, next: number, at: string) {
    if (next < previous || (previous > 0 && next <= previous)) return false
    const rows = await this.db.update(userPasskeys)
      .set({ counter: next, lastUsedAt: at })
      .where(and(eq(userPasskeys.id, id), eq(userPasskeys.counter, previous), isNull(userPasskeys.revokedAt)))
      .returning({ id: userPasskeys.id })
    return rows.length === 1
  }

  async revokePasskey(userId: string, id: string, at: string) {
    const rows = await this.db.update(userPasskeys)
      .set({ revokedAt: at })
      .where(and(eq(userPasskeys.userId, userId), eq(userPasskeys.id, id), isNull(userPasskeys.revokedAt)))
      .returning({ id: userPasskeys.id })
    return rows.length === 1
  }

  async putChallenge(challenge: PasskeyChallenge) {
    // Bound persistent challenge growth without depending on scheduler cadence.
    await this.db.delete(passkeyChallenges).where(lt(passkeyChallenges.expiresAt, challenge.createdAt))
    await this.db.insert(passkeyChallenges).values(challenge)
  }

  async claimChallenge(id: string, kind: PasskeyChallenge['kind'], at: string) {
    const rows = await this.db.update(passkeyChallenges).set({ consumedAt: at })
      .where(and(
        eq(passkeyChallenges.id, id),
        eq(passkeyChallenges.kind, kind),
        gt(passkeyChallenges.expiresAt, at),
        isNull(passkeyChallenges.consumedAt),
      )).returning()
    return rows[0] ? challengeFromRow(rows[0]) : undefined
  }
}
