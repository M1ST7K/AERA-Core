import { createCipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import { bitrix24Installations } from './schema'
import {
  attestBitrixInstall,
  type BitrixInstallGrant,
  type BitrixInstallVerifier,
} from '../../../apps/api/src/bitrix24-install'

/**
 * An installation is NOT a workspace consent. Only the member_id owns this
 * journal. Installer and system-user credentials are AES-GCM sealed separately
 * and can never be returned by an install HTTP response.
 */
export class DrizzleBitrix24InstallStore {
  private readonly key: Buffer

  constructor(private readonly db: AeraDatabase, credentialsKeyBase64: string) {
    const root = Buffer.from(credentialsKeyBase64, 'base64')
    if (root.length !== 32) throw new Error('BITRIX_INSTALL_CIPHER_UNAVAILABLE')
    this.key = createHmac('sha256', root).update('aera:bitrix24-install:v1').digest()
  }

  private digest(memberId: string, token: string): string {
    return createHmac('sha256', this.key)
      .update(JSON.stringify([memberId, token])).digest('hex')
  }

  private sameDigest(a: string, b: string): boolean {
    const x = Buffer.from(a, 'hex')
    const y = Buffer.from(b, 'hex')
    return x.length === 32 && y.length === 32 && timingSafeEqual(x, y)
  }

  private seal(grant: BitrixInstallGrant): string {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(Buffer.from(JSON.stringify([grant.memberId, grant.kind, grant.portal])))
    const body = Buffer.concat([
      cipher.update(JSON.stringify({
        accessToken: grant.accessToken,
        refreshToken: grant.refreshToken,
        expiresIn: grant.expiresIn,
        scopes: grant.scope,
      }), 'utf8'),
      cipher.final(),
    ])
    return ['v1', nonce.toString('base64url'),
      cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.')
  }

  /**
   * First install and changed application_token are proven against the fixed
   * OAuth server OUTSIDE a database transaction. A second check inside the
   * serialized transaction closes the first-install and update races.
   * Already trusted tokens can accept token-less system-user events.
   */
  async accept(
    grant: BitrixInstallGrant,
    eventSeconds: number,
    expectedClientId: string,
    verifier?: BitrixInstallVerifier,
  ): Promise<void> {
    if (!Number.isSafeInteger(eventSeconds) || eventSeconds < 1_577_836_800 ||
        eventSeconds > Math.floor(Date.now() / 1000) + 300)
      throw new Error('BITRIX_INSTALL_INVALID')
    const fingerprint = this.digest(grant.memberId, grant.applicationToken)
    const [before] = await this.db.select().from(bitrix24Installations)
      .where(eq(bitrix24Installations.memberId, grant.memberId)).limit(1)
    const needsProof = !before || before.portal !== grant.portal ||
      !this.sameDigest(before.appTokenDigest, fingerprint)
    if (needsProof) {
      await attestBitrixInstall({
        portal: grant.portal,
        memberId: grant.memberId,
        applicationToken: grant.applicationToken,
        installerAccessToken: grant.installerAccessToken,
      }, expectedClientId, null, verifier)
    }
    await this.db.transaction(async (tx) => {
      // Multi-replica-safe even if this is the first ever callback for member_id.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'aera:bitrix24:install:' + grant.memberId}))`)
      const [previous] = await tx.select().from(bitrix24Installations)
        .where(eq(bitrix24Installations.memberId, grant.memberId)).limit(1).for('update')
      const same = Boolean(previous && previous.portal === grant.portal &&
        this.sameDigest(previous.appTokenDigest, fingerprint))
      // Another callback may have installed/rekeyed during our network proof.
      // Never accept a stale unverified grant under the new application token.
      if (!needsProof && !same) throw new Error('BITRIX_INSTALL_RETRY_REQUIRED')
      const eventAt = new Date(eventSeconds * 1_000).toISOString()
      const lastAt = same
        ? (grant.kind === 'installer' ? previous!.installerEventAt : previous!.systemEventAt)
        : null
      // Older callbacks may arrive after a refresh/update. Do not roll back
      // the stored grant, even for a valid constant application_token.
      if (lastAt && Date.parse(lastAt) >= Date.parse(eventAt)) return
      const nextGrant = grant.accessToken && grant.refreshToken ? this.seal(grant) : null
      await tx.insert(bitrix24Installations).values({
        memberId: grant.memberId,
        portal: grant.portal,
        appTokenDigest: fingerprint,
        installerGrantCipher: grant.kind === 'installer' ? (nextGrant ?? (same ? previous?.installerGrantCipher : null) ?? null)
          : (same ? previous?.installerGrantCipher : null) ?? null,
        systemGrantCipher: grant.kind === 'system' ? (nextGrant ?? (same ? previous?.systemGrantCipher : null) ?? null)
          : (same ? previous?.systemGrantCipher : null) ?? null,
        installerEventAt: grant.kind === 'installer' ? eventAt : (same ? previous?.installerEventAt : null) ?? null,
        systemEventAt: grant.kind === 'system' ? eventAt : (same ? previous?.systemEventAt : null) ?? null,
        updatedAt: new Date().toISOString(),
      }).onConflictDoUpdate({
        target: bitrix24Installations.memberId,
        set: {
          portal: grant.portal,
          appTokenDigest: fingerprint,
          installerGrantCipher: grant.kind === 'installer' ? (nextGrant ?? (same ? previous?.installerGrantCipher : null) ?? null)
            : (same ? previous?.installerGrantCipher : null) ?? null,
          systemGrantCipher: grant.kind === 'system' ? (nextGrant ?? (same ? previous?.systemGrantCipher : null) ?? null)
            : (same ? previous?.systemGrantCipher : null) ?? null,
          installerEventAt: grant.kind === 'installer' ? eventAt : (same ? previous?.installerEventAt : null) ?? null,
          systemEventAt: grant.kind === 'system' ? eventAt : (same ? previous?.systemEventAt : null) ?? null,
          updatedAt: new Date().toISOString(),
        },
      })
    })
  }
}
