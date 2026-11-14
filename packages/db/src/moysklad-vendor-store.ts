import { createCipheriv, createDecipheriv, createHmac, createHash, randomBytes } from 'node:crypto'
import { and, asc, eq, isNull, lt, or, sql } from 'drizzle-orm'
import { connectorCredentials, connections, moyskladVendorClaimTickets, moyskladVendorInstallations, moyskladVendorJti, moyskladVendorRequests, syncJobs } from './schema'
import type { AeraDatabase } from './store'

/** Global, unclaimed vendor installations live outside a tenant until owner proof. */
export type VendorInstallationState = Readonly<{
  appId: string
  accountId: string
  phase: 'PENDING_OWNER_CLAIM' | 'CLAIMING' | 'ACTIVE' | 'SUSPENDED' | 'UNINSTALLED'
  workspaceId: string | null
  claimExpiresAt?: string | null
}>

export interface VendorAtomicTransaction {
  consumeUniqueJti(jti: string, validUntilSeconds: number): Promise<boolean>
  getCommittedRequest(requestId: string): Promise<Readonly<{
    fingerprint: string | null
    status: string | null
  }> | null>
  recordCommittedRequest(requestId: string, fingerprint: string, status: string): Promise<boolean>
  get(appId: string, accountId: string): Promise<VendorInstallationState | null>
  write(state: VendorInstallationState, tokens?: readonly string[]): Promise<void>
}

/**
 * The 32-byte AERA_CREDENTIALS_KEY is NOT used directly for Vendor tokens.
 * Derive a provider-specific AES-GCM key and bind ciphertext to (app, account).
 * Until a verified owner claim is implemented, this file never exports a decryptor
 * to the API route. A signed provider install is NOT a workspace consent.
 */
export class MoyskladVendorTokenCipher {
  private readonly key: Buffer

  constructor(credentialsKeyBase64: string) {
    const root = Buffer.from(credentialsKeyBase64, 'base64')
    if (root.length !== 32) throw new Error('Vendor token encryption key unavailable')
    this.key = createHmac('sha256', root).update('aera:moysklad:vendor-pending:v1').digest()
  }

  adminIdentityHash(userUid: string): string {
    return createHmac('sha256', this.key)
      .update('aera:moysklad:vendor-admin-user:v1:' + userUid)
      .digest('hex')
  }

  private aad(appId: string, accountId: string) {
    return Buffer.from(JSON.stringify([appId, accountId]), 'utf8')
  }

  seal(appId: string, accountId: string, token: string): string {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(this.aad(appId, accountId))
    const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
    return [
      'v1',
      nonce.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      body.toString('base64url'),
    ].join('.')
  }

  /** Reserved for a future owner-verified activation, never a Vendor callback response. */
  open(appId: string, accountId: string, envelope: string): string {
    const parts = envelope.split('.')
    if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Invalid Vendor ciphertext')
    const nonce = Buffer.from(parts[1]!, 'base64url')
    const tag = Buffer.from(parts[2]!, 'base64url')
    if (nonce.length !== 12 || tag.length !== 16) throw new Error('Invalid Vendor ciphertext')
    const decipher = createDecipheriv('aes-256-gcm', this.key, nonce)
    decipher.setAAD(this.aad(appId, accountId))
    decipher.setAuthTag(tag)
    return Buffer.concat([
      decipher.update(Buffer.from(parts[3]!, 'base64url')),
      decipher.final(),
    ]).toString('utf8')
  }
}

/**
 * A single PostgreSQL transaction covers both HS256 JWT replay consumption and the
 * lifecycle/grant update. An invalid request rolls back its JTI. A concurrent
 * update of the same vendor account is serialized across all API replicas.
 */
export class DrizzleMoyskladVendorStore {
  constructor(
    private readonly db: AeraDatabase,
    private readonly cipher: MoyskladVendorTokenCipher,
  ) {}

  async atomic<T>(fn: (transaction: VendorAtomicTransaction) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const api: VendorAtomicTransaction = {
        consumeUniqueJti: async (jti, validUntilSeconds) => {
          if (!Number.isSafeInteger(validUntilSeconds)) return false
          const expiresAt = new Date(validUntilSeconds * 1000).toISOString()
          const rows = await tx
            .insert(moyskladVendorJti)
            .values({ jti, expiresAt })
            .onConflictDoNothing()
            .returning({ jti: moyskladVendorJti.jti })
          return rows.length === 1
        },
        getCommittedRequest: async (requestId) => {
          const [row] = await tx.select({
            fingerprint: moyskladVendorRequests.requestFingerprint,
            status: moyskladVendorRequests.responseStatus,
          }).from(moyskladVendorRequests)
            .where(eq(moyskladVendorRequests.requestId, requestId))
            .limit(1)
          return row ?? null
        },
        recordCommittedRequest: async (requestId, fingerprint, status) => {
          if (!/^[a-f0-9]{64}$/.test(fingerprint) ||
              !['SettingsRequired', 'Activated', 'Suspended', 'Uninstalled'].includes(status))
            throw new Error('Invalid Vendor replay receipt')
          const expiresAt = new Date(Date.now() + 25 * 60 * 60_000).toISOString()
          const rows = await tx.insert(moyskladVendorRequests)
            .values({ requestId, expiresAt, requestFingerprint: fingerprint, responseStatus: status })
            .onConflictDoNothing()
            .returning({ requestId: moyskladVendorRequests.requestId })
          return rows.length === 1
        },
        get: async (appId, accountId) => {
          // pg_advisory_xact_lock closes the concurrent-new-install gap when no row
          // exists yet, where SELECT FOR UPDATE would otherwise lock nothing.
          const key = `aera:moysklad:vendor:${appId}:${accountId}`
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`)
          const [row] = await tx
            .select()
            .from(moyskladVendorInstallations)
            .where(
              and(
                eq(moyskladVendorInstallations.appId, appId),
                eq(moyskladVendorInstallations.accountId, accountId),
              ),
            )
            .limit(1)
            .for('update')
          if (!row) return null
          return {
            appId: row.appId,
            accountId: row.accountId,
            phase: row.phase as VendorInstallationState['phase'],
            workspaceId: row.workspaceId,
            claimExpiresAt: row.claimExpiresAt,
          }
        },
        write: async (state, tokens) => {
          const [prior] = await tx
            .select({
              tokenCiphertext: moyskladVendorInstallations.tokenCiphertext,
              connectionId: moyskladVendorInstallations.connectionId,
              workspaceId: moyskladVendorInstallations.workspaceId,
              claimExpiresAt: moyskladVendorInstallations.claimExpiresAt,
              phase: moyskladVendorInstallations.phase,
              activationAckAt: moyskladVendorInstallations.activationAckAt,
              activationAttemptAt: moyskladVendorInstallations.activationAttemptAt,
            })
            .from(moyskladVendorInstallations)
            .where(
              and(
                eq(moyskladVendorInstallations.appId, state.appId),
                eq(moyskladVendorInstallations.accountId, state.accountId),
              ),
            )
            .limit(1)
            .for('update')

          const token = tokens?.[0]
          const active = state.phase === 'ACTIVE'
          const pending = state.phase === 'PENDING_OWNER_CLAIM'
          const claiming = state.phase === 'CLAIMING'
          const tokenCiphertext =
            active || pending || claiming
              ? token
                ? this.cipher.seal(state.appId, state.accountId, token)
                : (prior?.tokenCiphertext ?? null)
              : null
          if ((active || pending || claiming) && !tokenCiphertext)
            throw new Error('Vendor pending credential missing')
          if (active && (!state.workspaceId || !prior?.connectionId))
            throw new Error('Vendor activation requires verified source')
          if (claiming && (!state.workspaceId || !prior?.claimExpiresAt ||
              prior.workspaceId !== state.workspaceId))
            throw new Error('Vendor claim lease invalid')

          // A signed Suspend/Uninstall/Reinstall must IMMEDIATELY revoke the
          // workspace connection inside the SAME transaction. Merely deleting
          // the global Vendor token leaves a copy in the source vault and is unsafe.
          if (prior?.connectionId && prior.workspaceId && !active) {
            await tx.update(connections).set({
              status: 'disconnected',
              lastErrorCode: 'MOYSKLAD_VENDOR_ACCESS_REVOKED',
            }).where(and(eq(connections.id, prior.connectionId),
              eq(connections.workspaceId, prior.workspaceId)))
            await tx.delete(connectorCredentials).where(and(
              eq(connectorCredentials.connectionId, prior.connectionId),
              eq(connectorCredentials.workspaceId, prior.workspaceId),
            ))
          }

          const row = {
            appId: state.appId,
            accountId: state.accountId,
            phase: state.phase,
            workspaceId: active || claiming ? state.workspaceId : null,
            connectionId: active ? prior!.connectionId : null,
            tokenCiphertext,
            claimExpiresAt: claiming ? prior!.claimExpiresAt : null,
            // A fresh install/reinstall/resume invalidates any previous provider ACK.
            activationAckAt: active && prior?.phase === 'ACTIVE'
              ? prior.activationAckAt : null,
            activationAttemptAt: active && prior?.phase === 'ACTIVE'
              ? prior.activationAttemptAt : null,
            updatedAt: new Date().toISOString(),
          }
          await tx
            .insert(moyskladVendorInstallations)
            .values(row)
            .onConflictDoUpdate({
              target: [moyskladVendorInstallations.appId, moyskladVendorInstallations.accountId],
              set: {
                phase: row.phase,
                workspaceId: row.workspaceId,
                connectionId: row.connectionId,
                tokenCiphertext: row.tokenCiphertext,
                claimExpiresAt: row.claimExpiresAt,
                activationAckAt: row.activationAckAt,
                activationAttemptAt: row.activationAttemptAt,
                updatedAt: row.updatedAt,
              },
            })
        },
      }
      // The event transaction owns the replay and installation writes. No
      // network calls or owner-claim decisions occur while these locks are held.
      return fn(api)
    })
  }


  private static readonly ticketTtlMs = 10 * 60_000
  private static readonly claimTtlMs = 10 * 60_000

  private ticketHash(ticket: string) {
    return createHash('sha256').update(ticket, 'utf8').digest('hex')
  }

  /**
   * Mint only after a trusted Vendor API /context/user exchange returned
   * role=admin for this installed account. Ticket is a 256-bit bearer and is
   * never stored in plaintext; all previous unspent tickets are invalidated.
   */
  async issueAdminTicket(
    appId: string, accountId: string, userUid: string, now = new Date(),
  ): Promise<string> {
    if (!/^[0-9a-f-]{36}$/i.test(appId) ||
        !/^[0-9a-f-]{36}$/i.test(accountId) ||
        !userUid || userUid.length > 256 || !Number.isFinite(now.getTime()))
      throw new Error('MOYSKLAD_VENDOR_TICKET_UNAVAILABLE')
    const ticket = randomBytes(32).toString('base64url')
    const hash = this.ticketHash(ticket)
    await this.db.transaction(async (tx) => {
      const lockKey = `aera:moysklad:vendor:${appId}:${accountId}`
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
      const [install] = await tx.select()
        .from(moyskladVendorInstallations)
        .where(and(eq(moyskladVendorInstallations.appId, appId),
          eq(moyskladVendorInstallations.accountId, accountId)))
        .limit(1).for('update')
      if (!install || !install.tokenCiphertext)
        throw new Error('MOYSKLAD_VENDOR_TICKET_UNAVAILABLE')
      if (install.phase === 'ACTIVE')
        throw new Error('MOYSKLAD_VENDOR_ALREADY_CONNECTED')
      // A process may die after creating a source but before finalizing the
      // global owner claim. An expired CLAIMING lease must not permanently
      // block this account or leave an orphan source holding its Vendor token.
      // This runs ONLY when an attested provider admin requests another ticket,
      // under the same per-install advisory lock used by claim/finalize.
      let phase = install.phase
      let workspaceId = install.workspaceId
      if (phase === 'CLAIMING') {
        if (!workspaceId || !install.claimExpiresAt ||
            Date.parse(install.claimExpiresAt) > now.getTime())
          throw new Error('MOYSKLAD_VENDOR_TICKET_UNAVAILABLE')
        const staleSources = await tx.select({ id: connections.id }).from(connections)
          .where(and(
            eq(connections.workspaceId, workspaceId),
            eq(connections.sourceIdentity, 'rest-api:account:moysklad:' + accountId),
            sql`${connections.status} <> 'disconnected'`,
          ))
        for (const source of staleSources) {
          await tx.update(connections).set({
            status: 'disconnected',
            lastErrorCode: 'MOYSKLAD_VENDOR_CLAIM_EXPIRED',
          }).where(and(eq(connections.id, source.id),
            eq(connections.workspaceId, workspaceId)))
          await tx.delete(connectorCredentials).where(and(
            eq(connectorCredentials.connectionId, source.id),
            eq(connectorCredentials.workspaceId, workspaceId),
          ))
        }
        await tx.update(moyskladVendorInstallations).set({
          phase: 'PENDING_OWNER_CLAIM',
          workspaceId: null,
          connectionId: null,
          claimExpiresAt: null,
          updatedAt: now.toISOString(),
        }).where(and(eq(moyskladVendorInstallations.appId, appId),
          eq(moyskladVendorInstallations.accountId, accountId)))
        phase = 'PENDING_OWNER_CLAIM'
        workspaceId = null
      }
      if (phase !== 'PENDING_OWNER_CLAIM' || workspaceId !== null)
        throw new Error('MOYSKLAD_VENDOR_TICKET_UNAVAILABLE')
      // Issuance by a second admin invalidates any previous outstanding link.
      await tx.delete(moyskladVendorClaimTickets).where(and(
        eq(moyskladVendorClaimTickets.appId, appId),
        eq(moyskladVendorClaimTickets.accountId, accountId),
      ))
      await tx.insert(moyskladVendorClaimTickets).values({
        ticketHash: hash, appId, accountId,
        userUidHash: this.cipher.adminIdentityHash(userUid),
        expiresAt: new Date(now.getTime() + DrizzleMoyskladVendorStore.ticketTtlMs).toISOString(),
        consumedAt: null,
      })
    })
    return ticket
  }

  /**
   * Consume the admin ticket exactly once AND claim a global per-account lease
   * before any provider call or AERA source creation. The signed install token
   * can be unsealed only in API memory, never returned from a customer route.
   */
  async startOwnerClaim(
    ticket: string, workspaceId: string, expectedAppId: string, now = new Date(),
  ): Promise<Readonly<{
    appId: string
    accountId: string
    workspaceId: string
    accessToken: string
    claimExpiresAt: string
  }>> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket) ||
        !/^ws_[0-9a-f-]{36}$/i.test(workspaceId) ||
        !Number.isFinite(now.getTime()))
      throw new Error('MOYSKLAD_VENDOR_CLAIM_INVALID')
    const hash = this.ticketHash(ticket)
    return this.db.transaction(async (tx) => {
      const [entry] = await tx.select().from(moyskladVendorClaimTickets)
        .where(eq(moyskladVendorClaimTickets.ticketHash, hash)).limit(1).for('update')
      if (!entry || entry.appId !== expectedAppId ||
          entry.consumedAt !== null || Date.parse(entry.expiresAt) <= now.getTime())
        throw new Error('MOYSKLAD_VENDOR_CLAIM_INVALID')
      const lockKey = `aera:moysklad:vendor:${entry.appId}:${entry.accountId}`
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
      const [install] = await tx.select().from(moyskladVendorInstallations)
        .where(and(eq(moyskladVendorInstallations.appId, entry.appId),
          eq(moyskladVendorInstallations.accountId, entry.accountId)))
        .limit(1).for('update')
      if (!install || install.phase !== 'PENDING_OWNER_CLAIM' ||
          install.workspaceId !== null || install.connectionId !== null ||
          !install.tokenCiphertext)
        throw new Error('MOYSKLAD_VENDOR_CLAIM_INVALID')
      const expiresAt = new Date(now.getTime() + DrizzleMoyskladVendorStore.claimTtlMs).toISOString()
      const accessToken = this.cipher.open(entry.appId, entry.accountId, install.tokenCiphertext)
      await tx.update(moyskladVendorClaimTickets).set({
        consumedAt: now.toISOString(),
      }).where(eq(moyskladVendorClaimTickets.ticketHash, hash))
      await tx.update(moyskladVendorInstallations).set({
        phase: 'CLAIMING',
        workspaceId,
        claimExpiresAt: expiresAt,
        updatedAt: now.toISOString(),
      }).where(and(eq(moyskladVendorInstallations.appId, entry.appId),
        eq(moyskladVendorInstallations.accountId, entry.accountId)))
      return { appId: entry.appId, accountId: entry.accountId,
        workspaceId, accessToken, claimExpiresAt: expiresAt }
    })
  }

  async finishOwnerClaim(
    claim: Readonly<{ appId: string; accountId: string; workspaceId: string; claimExpiresAt: string }>,
    connectionId: string, now = new Date(),
  ) {
    return this.db.transaction(async (tx) => {
      const lockKey = `aera:moysklad:vendor:${claim.appId}:${claim.accountId}`
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
      const [install] = await tx.select().from(moyskladVendorInstallations)
        .where(and(eq(moyskladVendorInstallations.appId, claim.appId),
          eq(moyskladVendorInstallations.accountId, claim.accountId)))
        .limit(1).for('update')
      if (!install || install.phase !== 'CLAIMING' ||
          install.workspaceId !== claim.workspaceId ||
          install.claimExpiresAt !== claim.claimExpiresAt ||
          Date.parse(install.claimExpiresAt) <= now.getTime() ||
          !install.tokenCiphertext)
        throw new Error('MOYSKLAD_VENDOR_CLAIM_EXPIRED')
      const [source] = await tx.select({
        id: connections.id, sourceIdentity: connections.sourceIdentity,
      }).from(connections).where(and(
        eq(connections.id, connectionId),
        eq(connections.workspaceId, claim.workspaceId),
        eq(connections.providerKey, 'rest-api'),
        sql`${connections.status} <> 'disconnected'`,
      )).limit(1)
      if (!source || source.sourceIdentity !==
        `rest-api:account:moysklad:${claim.accountId}`)
        throw new Error('MOYSKLAD_VENDOR_SOURCE_UNVERIFIED')
      await tx.update(moyskladVendorInstallations).set({
        phase: 'ACTIVE',
        connectionId,
        claimExpiresAt: null,
        activationAckAt: null,
        activationAttemptAt: null,
        updatedAt: now.toISOString(),
      }).where(and(eq(moyskladVendorInstallations.appId, claim.appId),
        eq(moyskladVendorInstallations.accountId, claim.accountId)))
      return true
    })
  }

  async abortOwnerClaim(
    claim: Readonly<{ appId: string; accountId: string; workspaceId: string; claimExpiresAt: string }>,
    now = new Date(),
    /** Exact candidate source created by this claim; never revoke an unrelated connection. */
    createdConnectionId?: string,
  ) {
    await this.db.transaction(async (tx) => {
      const lockKey = `aera:moysklad:vendor:${claim.appId}:${claim.accountId}`
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
      const [install] = await tx.select().from(moyskladVendorInstallations)
        .where(and(
          eq(moyskladVendorInstallations.appId, claim.appId),
          eq(moyskladVendorInstallations.accountId, claim.accountId),
        )).limit(1).for('update')
      // A concurrent signed uninstall/suspend/reinstall must not be undone.
      if (!install || install.phase !== 'CLAIMING' ||
          install.workspaceId !== claim.workspaceId ||
          install.claimExpiresAt !== claim.claimExpiresAt) return
      if (createdConnectionId) {
        // Compensate in the SAME PostgreSQL transaction as lease rollback, even
        // if the API runtime's best-effort removeConnection threw.
        const [candidate] = await tx.select({ id: connections.id }).from(connections)
          .where(and(eq(connections.id, createdConnectionId),
            eq(connections.workspaceId, claim.workspaceId),
            eq(connections.providerKey, 'rest-api'),
            eq(connections.sourceIdentity, 'rest-api:account:moysklad:' + claim.accountId)))
          .limit(1)
        if (candidate) {
          await tx.update(connections).set({
            status: 'disconnected', lastErrorCode: 'MOYSKLAD_VENDOR_CLAIM_ABORTED',
          }).where(eq(connections.id, createdConnectionId))
          await tx.delete(connectorCredentials).where(and(
            eq(connectorCredentials.connectionId, createdConnectionId),
            eq(connectorCredentials.workspaceId, claim.workspaceId),
          ))
        }
      }
      await tx.update(moyskladVendorInstallations).set({
        phase: 'PENDING_OWNER_CLAIM',
        workspaceId: null,
        claimExpiresAt: null,
        updatedAt: now.toISOString(),
      }).where(and(eq(moyskladVendorInstallations.appId, claim.appId),
        eq(moyskladVendorInstallations.accountId, claim.accountId),
        eq(moyskladVendorInstallations.phase, 'CLAIMING'),
        eq(moyskladVendorInstallations.workspaceId, claim.workspaceId),
        eq(moyskladVendorInstallations.claimExpiresAt, claim.claimExpiresAt)))
    })
  }

  /**
   * Retryable Vendor API Activated acknowledgment, only after a durable initial
   * job succeeds and this exact business source is healthy. The shared per-account
   * advisory lock serializes the bounded outbound PUT against signed Suspend/
   * Uninstall/Resume events, preventing late activation of a revoked installation.
   *
   * Successful upstream + failed DB commit can safely retry the idempotent PUT.
   * No worker ever receives the Vendor service signing key.
   */
  async acknowledgeSyncedActivations(
    expectedAppId: string,
    announce: (appId: string, accountId: string) => Promise<boolean>,
    now = new Date(),
  ): Promise<{ attempted: number; acknowledged: number }> {
    if (!Number.isFinite(now.getTime())) throw new Error('Invalid activation clock')
    const attemptBefore = new Date(now.getTime() - 60_000).toISOString()
    const candidates = await this.db.select({
      appId: moyskladVendorInstallations.appId,
      accountId: moyskladVendorInstallations.accountId,
    }).from(moyskladVendorInstallations).where(and(
      eq(moyskladVendorInstallations.appId, expectedAppId),
      eq(moyskladVendorInstallations.phase, 'ACTIVE'),
      isNull(moyskladVendorInstallations.activationAckAt),
      or(isNull(moyskladVendorInstallations.activationAttemptAt),
        lt(moyskladVendorInstallations.activationAttemptAt, attemptBefore)),
    )).orderBy(asc(moyskladVendorInstallations.activationAttemptAt)).limit(8)
    let attempted = 0
    let acknowledged = 0
    for (const candidate of candidates) {
      const result = await this.db.transaction(async (tx): Promise<'skipped' | 'failed' | 'acknowledged'> => {
        const key = `aera:moysklad:vendor:${candidate.appId}:${candidate.accountId}`
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`)
        const [install] = await tx.select().from(moyskladVendorInstallations).where(and(
          eq(moyskladVendorInstallations.appId, candidate.appId),
          eq(moyskladVendorInstallations.accountId, candidate.accountId),
        )).limit(1).for('update')
        if (!install || install.phase !== 'ACTIVE' ||
            !install.workspaceId || !install.connectionId ||
            !install.tokenCiphertext || install.activationAckAt ||
            (install.activationAttemptAt && Date.parse(install.activationAttemptAt) >= Date.parse(attemptBefore)))
          return 'skipped'
        const [source] = await tx.select({ id: connections.id })
          .from(connections).where(and(
            eq(connections.id, install.connectionId),
            eq(connections.workspaceId, install.workspaceId),
            eq(connections.providerKey, 'rest-api'),
            eq(connections.sourceIdentity, 'rest-api:account:moysklad:' + install.accountId),
            eq(connections.status, 'healthy'),
          )).limit(1)
        if (!source) return 'skipped'
        const [successfulInitial] = await tx.select({ id: syncJobs.id })
          .from(syncJobs).where(and(
            eq(syncJobs.workspaceId, install.workspaceId),
            eq(syncJobs.connectionId, install.connectionId),
            eq(syncJobs.kind, 'initial'),
            eq(syncJobs.state, 'succeeded'),
          )).limit(1)
        if (!successfulInitial) return 'skipped'
        // Intentionally keep the DB/advisory lock across the bounded provider
        // network call: an incoming uninstall must wait and then revoke, rather
        // than racing an obsolete Activated PUT after its revocation.
        let accepted = false
        try { accepted = await announce(candidate.appId, candidate.accountId) }
        catch { accepted = false }
        await tx.update(moyskladVendorInstallations).set({
          activationAttemptAt: now.toISOString(),
          activationAckAt: accepted ? now.toISOString() : null,
        }).where(and(
          eq(moyskladVendorInstallations.appId, candidate.appId),
          eq(moyskladVendorInstallations.accountId, candidate.accountId),
        ))
        return accepted ? 'acknowledged' : 'failed'
      })
      if (result !== 'skipped') attempted += 1
      if (result === 'acknowledged') acknowledged += 1
    }
    return { attempted, acknowledged }
  }

  async cleanupExpiredReplay(at = new Date()) {
    const cutoff = at.toISOString()
    await this.db.delete(moyskladVendorJti).where(lt(moyskladVendorJti.expiresAt, cutoff))
    await this.db.delete(moyskladVendorRequests).where(lt(moyskladVendorRequests.expiresAt, cutoff))
  }
}
