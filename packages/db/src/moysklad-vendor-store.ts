import { createCipheriv, createDecipheriv, createHmac, createHash, randomBytes } from 'node:crypto'
import { and, eq, lt, gt, isNull, or, sql } from 'drizzle-orm'
import { connectorCredentials, connections, moyskladVendorClaimTickets, moyskladVendorInstallations, moyskladVendorJti, moyskladVendorRequests } from './schema'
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
  consumeUniqueRequestId(requestId: string): Promise<boolean>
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
        consumeUniqueRequestId: async (requestId) => {
          const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString()
          const rows = await tx
            .insert(moyskladVendorRequests)
            .values({ requestId, expiresAt })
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

  async cleanupExpiredReplay(at = new Date()) {
    const cutoff = at.toISOString()
    await this.db.delete(moyskladVendorJti).where(lt(moyskladVendorJti.expiresAt, cutoff))
    await this.db.delete(moyskladVendorRequests).where(lt(moyskladVendorRequests.expiresAt, cutoff))
  }
}
