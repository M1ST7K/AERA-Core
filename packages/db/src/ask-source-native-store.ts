import { createHash, randomUUID } from 'node:crypto'
import { and, eq, gt, isNull, ne } from 'drizzle-orm'
import {
  ASK_SOURCE_NATIVE_MAX_DAYS,
  ASK_SOURCE_NATIVE_PAGE_SIZE,
  ASK_SOURCE_NATIVE_PURPOSE,
  isAskSourceNativeResourceKey,
  validAskSourceNativeFields,
} from '@aera/domain'
import {
  askSourceNativeConsents,
  auditLog,
  connections,
  connectorCredentials,
  workspaceMemberships,
  workspaces,
} from './schema'
import type { AeraDatabase } from './store'

export type AskSourceNativeScope = {
  workspaceId: string
  connectionId: string
  resourceKey: string
}
export type AskSourceNativeGrant = AskSourceNativeScope & {
  fields: string[]
  approvedAt: string
  expiresAt: string
  configDigest: string
  revision: string
  purpose: typeof ASK_SOURCE_NATIVE_PURPOSE
}
const eligibleResource = (config: unknown, resourceKey: string) => {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false
  const resources = (config as Record<string, unknown>)['resources']
  if (!Array.isArray(resources)) return false
  return resources.some((resource) => {
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return false
    const row = resource as Record<string, unknown>
    const pagination = row['pagination'] as Record<string, unknown> | undefined
    return (
      row['key'] === resourceKey &&
      (row['method'] === undefined || row['method'] === 'GET') &&
      row['window'] !== 'daily' &&
      (!pagination || ['none', 'offset', 'page'].includes(String(pagination['kind'])))
    )
  })
}
const digest = (config: unknown) =>
  createHash('sha256').update(JSON.stringify(config)).digest('hex')

export class DrizzleAskSourceNativeStore {
  constructor(private readonly db: AeraDatabase) {}

  /** Read-side actor gate: never unlock a provider credential for a non-owner. */
  async actorCanRead(input: { workspaceId: string; actorId: string }): Promise<boolean> {
    if (!input.workspaceId || !input.actorId || input.actorId.length > 128) return false
    const [actor] = await this.db
      .select({
        role: workspaceMemberships.role,
        membershipStatus: workspaceMemberships.status,
        workspaceStatus: workspaces.status,
      })
      .from(workspaceMemberships)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
      .where(
        and(
          eq(workspaceMemberships.workspaceId, input.workspaceId),
          eq(workspaceMemberships.userId, input.actorId),
        ),
      )
      .limit(1)
    return (
      actor?.role === 'owner' &&
      actor.membershipStatus === 'active' &&
      actor.workspaceStatus === 'active'
    )
  }

  async grant(
    input: AskSourceNativeScope & {
      approvedBy: string
      approvedAt: string
      expiresAt: string
      fields: string[]
    },
  ): Promise<AskSourceNativeGrant> {
    const issued = Date.parse(input.approvedAt)
    const expires = Date.parse(input.expiresAt)
    if (
      !isAskSourceNativeResourceKey(input.resourceKey) ||
      !input.workspaceId ||
      !input.connectionId ||
      !input.approvedBy ||
      input.approvedBy.length > 128 ||
      !validAskSourceNativeFields(input.fields) ||
      !Number.isFinite(issued) ||
      !Number.isFinite(expires) ||
      expires <= issued ||
      expires - issued > ASK_SOURCE_NATIVE_MAX_DAYS * 86_400_000
    )
      throw new Error('ASK_SOURCE_NATIVE_INVALID_CONSENT')
    let configDigest: string | undefined
    const revision = randomUUID()
    await this.db.transaction(async (tx) => {
      const [owner] = await tx
        .select()
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.userId, input.approvedBy),
          ),
        )
        .for('update')
        .limit(1)
      if (!owner || owner.role !== 'owner' || owner.status !== 'active')
        throw new Error('ASK_SOURCE_NATIVE_OWNER_DENIED')
      const [workspace] = await tx
        .select({ status: workspaces.status })
        .from(workspaces)
        .where(eq(workspaces.id, input.workspaceId))
        .limit(1)
      if (workspace?.status !== 'active') throw new Error('ASK_SOURCE_NATIVE_WORKSPACE_INACTIVE')
      const [connection] = await tx
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.workspaceId, input.workspaceId),
            eq(connections.id, input.connectionId),
            eq(connections.providerKey, 'rest-api'),
            ne(connections.status, 'disconnected'),
          ),
        )
        .for('update')
        .limit(1)
      if (!connection || !eligibleResource(connection.config, input.resourceKey))
        throw new Error('ASK_SOURCE_NATIVE_RESOURCE_UNAVAILABLE')
      // Verified identity survives routine OAuth token rotation; legacy sources
      // without an identity must re-consent after ANY credential replacement.
      let legacyCredentialEpoch: string | null = null
      if (!connection.sourceIdentity) {
        const [credential] = await tx
          .select({
            createdAt: connectorCredentials.createdAt,
            rotatedAt: connectorCredentials.rotatedAt,
            iv: connectorCredentials.iv,
            authTag: connectorCredentials.authTag,
            keyVersion: connectorCredentials.keyVersion,
          })
          .from(connectorCredentials)
          .where(
            and(
              eq(connectorCredentials.workspaceId, input.workspaceId),
              eq(connectorCredentials.connectionId, input.connectionId),
            ),
          )
          .for('update')
          .limit(1)
        if (!credential) throw new Error('ASK_SOURCE_NATIVE_ACCOUNT_NOT_VERIFIED')
        legacyCredentialEpoch = [
          credential.keyVersion,
          credential.iv,
          credential.authTag,
          new Date(credential.rotatedAt ?? credential.createdAt).toISOString(),
        ].join(':')
      }
      const pinnedDigest = digest([
        connection.config,
        connection.sourceIdentity,
        connection.providerVersion,
        legacyCredentialEpoch,
      ])
      configDigest = pinnedDigest
      await tx
        .insert(askSourceNativeConsents)
        .values({
          workspaceId: input.workspaceId,
          connectionId: input.connectionId,
          resourceKey: input.resourceKey,
          purpose: ASK_SOURCE_NATIVE_PURPOSE,
          fields: input.fields,
          configDigest: pinnedDigest,
          approvedBy: input.approvedBy,
          approvedAt: input.approvedAt,
          expiresAt: input.expiresAt,
          revision,
          enabled: true,
          revokedAt: null,
        })
        .onConflictDoUpdate({
          target: [
            askSourceNativeConsents.workspaceId,
            askSourceNativeConsents.connectionId,
            askSourceNativeConsents.resourceKey,
            askSourceNativeConsents.purpose,
          ],
          set: {
            fields: input.fields,
            configDigest: pinnedDigest,
            approvedBy: input.approvedBy,
            approvedAt: input.approvedAt,
            expiresAt: input.expiresAt,
            revision,
            enabled: true,
            revokedAt: null,
          },
        })
      await tx.insert(auditLog).values({
        id: 'audit_' + randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.approvedBy,
        action: 'ASK_SOURCE_NATIVE_GRANT',
        targetType: 'ask_source_native_resource',
        targetId: input.connectionId + ':' + input.resourceKey,
        at: input.approvedAt,
        details: { purpose: ASK_SOURCE_NATIVE_PURPOSE, fieldCount: input.fields.length },
      })
    })
    return {
      workspaceId: input.workspaceId,
      connectionId: input.connectionId,
      resourceKey: input.resourceKey,
      fields: [...input.fields],
      configDigest: configDigest!,
      approvedAt: input.approvedAt,
      expiresAt: input.expiresAt,
      revision,
      purpose: ASK_SOURCE_NATIVE_PURPOSE,
    }
  }

  async grantSummary(
    input: AskSourceNativeScope & { at: string },
  ): Promise<AskSourceNativeGrant | null> {
    if (!isAskSourceNativeResourceKey(input.resourceKey) || !Number.isFinite(Date.parse(input.at)))
      return null
    const [row] = await this.db
      .select({
        fields: askSourceNativeConsents.fields,
        configDigest: askSourceNativeConsents.configDigest,
        approvedAt: askSourceNativeConsents.approvedAt,
        expiresAt: askSourceNativeConsents.expiresAt,
        revision: askSourceNativeConsents.revision,
        connectionConfig: connections.config,
        connectionSourceIdentity: connections.sourceIdentity,
        connectionProviderVersion: connections.providerVersion,
      })
      .from(askSourceNativeConsents)
      .innerJoin(
        connections,
        and(
          eq(connections.id, askSourceNativeConsents.connectionId),
          eq(connections.workspaceId, askSourceNativeConsents.workspaceId),
          eq(connections.providerKey, 'rest-api'),
          ne(connections.status, 'disconnected'),
        ),
      )
      .innerJoin(
        workspaceMemberships,
        and(
          eq(workspaceMemberships.workspaceId, askSourceNativeConsents.workspaceId),
          eq(workspaceMemberships.userId, askSourceNativeConsents.approvedBy),
          eq(workspaceMemberships.role, 'owner'),
          eq(workspaceMemberships.status, 'active'),
        ),
      )
      .innerJoin(
        workspaces,
        and(
          eq(workspaces.id, askSourceNativeConsents.workspaceId),
          eq(workspaces.status, 'active'),
        ),
      )
      .where(
        and(
          eq(askSourceNativeConsents.workspaceId, input.workspaceId),
          eq(askSourceNativeConsents.connectionId, input.connectionId),
          eq(askSourceNativeConsents.resourceKey, input.resourceKey),
          eq(askSourceNativeConsents.purpose, ASK_SOURCE_NATIVE_PURPOSE),
          eq(askSourceNativeConsents.enabled, true),
          isNull(askSourceNativeConsents.revokedAt),
          gt(askSourceNativeConsents.expiresAt, input.at),
        ),
      )
      .limit(1)
    if (
      !row ||
      !validAskSourceNativeFields(row.fields) ||
      !eligibleResource(row.connectionConfig, input.resourceKey)
    )
      return null
    let legacyCredentialEpoch: string | null = null
    if (!row.connectionSourceIdentity) {
      const [credential] = await this.db
        .select({
          createdAt: connectorCredentials.createdAt,
          rotatedAt: connectorCredentials.rotatedAt,
          iv: connectorCredentials.iv,
          authTag: connectorCredentials.authTag,
          keyVersion: connectorCredentials.keyVersion,
        })
        .from(connectorCredentials)
        .where(
          and(
            eq(connectorCredentials.workspaceId, input.workspaceId),
            eq(connectorCredentials.connectionId, input.connectionId),
          ),
        )
        .limit(1)
      if (!credential) return null
      legacyCredentialEpoch = [
        credential.keyVersion,
        credential.iv,
        credential.authTag,
        new Date(credential.rotatedAt ?? credential.createdAt).toISOString(),
      ].join(':')
    }
    if (
      digest([
        row.connectionConfig,
        row.connectionSourceIdentity,
        row.connectionProviderVersion,
        legacyCredentialEpoch,
      ]) !== row.configDigest
    )
      return null
    return {
      workspaceId: input.workspaceId,
      connectionId: input.connectionId,
      resourceKey: input.resourceKey,
      fields: [...row.fields],
      approvedAt: new Date(row.approvedAt).toISOString(),
      expiresAt: new Date(row.expiresAt).toISOString(),
      configDigest: row.configDigest,
      revision: row.revision,
      purpose: ASK_SOURCE_NATIVE_PURPOSE,
    }
  }

  /**
   * Last authorization fence for a successfully fetched provider page.
   * The consent, actor, source identity and metadata-only read audit must be
   * accepted in ONE transaction. No customer values or field names enter the log.
   * Revocation/re-consent and source replacement cannot pass the row locks.
   */
  async auditRead(
    input: AskSourceNativeScope & {
      actorId: string
      revision: string
      configDigest: string
      requestedFields: string[]
      returnedRows: number
    },
  ): Promise<boolean> {
    if (
      !isAskSourceNativeResourceKey(input.resourceKey) ||
      !input.workspaceId ||
      !input.connectionId ||
      !input.actorId ||
      input.actorId.length > 128 ||
      !/^[a-z0-9_-]{1,128}$/i.test(input.revision) ||
      !/^[a-f0-9]{64}$/.test(input.configDigest) ||
      !validAskSourceNativeFields(input.requestedFields) ||
      !Number.isInteger(input.returnedRows) ||
      input.returnedRows < 0 ||
      input.returnedRows > ASK_SOURCE_NATIVE_PAGE_SIZE
    )
      return false

    return this.db.transaction(async (tx) => {
      // Approver identity is read before locks; the later consent row lock
      // validates it again. Lock all relevant actors in stable order before
      // the connection, preventing grant/read lock inversion for two owners.
      const [candidate] = await tx
        .select({
          approvedBy: askSourceNativeConsents.approvedBy,
        })
        .from(askSourceNativeConsents)
        .where(
          and(
            eq(askSourceNativeConsents.workspaceId, input.workspaceId),
            eq(askSourceNativeConsents.connectionId, input.connectionId),
            eq(askSourceNativeConsents.resourceKey, input.resourceKey),
            eq(askSourceNativeConsents.purpose, ASK_SOURCE_NATIVE_PURPOSE),
          ),
        )
        .limit(1)
      if (!candidate) return false
      const owners = [...new Set([input.actorId, candidate.approvedBy])].sort()
      for (const userId of owners) {
        const [owner] = await tx
          .select({
            role: workspaceMemberships.role,
            status: workspaceMemberships.status,
          })
          .from(workspaceMemberships)
          .where(
            and(
              eq(workspaceMemberships.workspaceId, input.workspaceId),
              eq(workspaceMemberships.userId, userId),
            ),
          )
          .for('update')
          .limit(1)
        if (owner?.role !== 'owner' || owner.status !== 'active') return false
      }

      const [workspace] = await tx
        .select({ status: workspaces.status })
        .from(workspaces)
        .where(eq(workspaces.id, input.workspaceId))
        .limit(1)
      if (workspace?.status !== 'active') return false

      const [connection] = await tx
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.workspaceId, input.workspaceId),
            eq(connections.id, input.connectionId),
            eq(connections.providerKey, 'rest-api'),
            ne(connections.status, 'disconnected'),
          ),
        )
        .for('update')
        .limit(1)
      if (!connection || !eligibleResource(connection.config, input.resourceKey)) return false

      let legacyCredentialEpoch: string | null = null
      if (!connection.sourceIdentity) {
        const [credential] = await tx
          .select({
            createdAt: connectorCredentials.createdAt,
            rotatedAt: connectorCredentials.rotatedAt,
            iv: connectorCredentials.iv,
            authTag: connectorCredentials.authTag,
            keyVersion: connectorCredentials.keyVersion,
          })
          .from(connectorCredentials)
          .where(
            and(
              eq(connectorCredentials.workspaceId, input.workspaceId),
              eq(connectorCredentials.connectionId, input.connectionId),
            ),
          )
          .for('update')
          .limit(1)
        if (!credential) return false
        legacyCredentialEpoch = [
          credential.keyVersion,
          credential.iv,
          credential.authTag,
          new Date(credential.rotatedAt ?? credential.createdAt).toISOString(),
        ].join(':')
      }
      if (
        digest([
          connection.config,
          connection.sourceIdentity,
          connection.providerVersion,
          legacyCredentialEpoch,
        ]) !== input.configDigest
      )
        return false

      const [grant] = await tx
        .select({
          revision: askSourceNativeConsents.revision,
          configDigest: askSourceNativeConsents.configDigest,
          fields: askSourceNativeConsents.fields,
          approvedBy: askSourceNativeConsents.approvedBy,
          enabled: askSourceNativeConsents.enabled,
          revokedAt: askSourceNativeConsents.revokedAt,
          expiresAt: askSourceNativeConsents.expiresAt,
        })
        .from(askSourceNativeConsents)
        .where(
          and(
            eq(askSourceNativeConsents.workspaceId, input.workspaceId),
            eq(askSourceNativeConsents.connectionId, input.connectionId),
            eq(askSourceNativeConsents.resourceKey, input.resourceKey),
            eq(askSourceNativeConsents.purpose, ASK_SOURCE_NATIVE_PURPOSE),
          ),
        )
        .for('update')
        .limit(1)
      if (
        !grant ||
        !grant.enabled ||
        grant.revokedAt !== null ||
        grant.approvedBy !== candidate.approvedBy ||
        grant.revision !== input.revision ||
        grant.configDigest !== input.configDigest ||
        Date.parse(grant.expiresAt) <= Date.now() ||
        !validAskSourceNativeFields(grant.fields) ||
        input.requestedFields.some((field) => !grant.fields.includes(field))
      )
        return false

      await tx.insert(auditLog).values({
        id: 'audit_' + randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        action: 'ASK_SOURCE_NATIVE_READ',
        targetType: 'ask_source_native_resource',
        targetId: input.connectionId + ':' + input.resourceKey,
        at: new Date().toISOString(),
        details: {
          purpose: ASK_SOURCE_NATIVE_PURPOSE,
          fieldCount: input.requestedFields.length,
          returnedRows: input.returnedRows,
          resourceScope: 'one_live_rest_page',
        },
      })
      return true
    })
  }

  async revoke(
    input: AskSourceNativeScope & {
      revokedBy: string
      at: string
    },
  ): Promise<void> {
    if (!isAskSourceNativeResourceKey(input.resourceKey) || !Number.isFinite(Date.parse(input.at)))
      throw new Error('ASK_SOURCE_NATIVE_INVALID_REVOKE')
    await this.db.transaction(async (tx) => {
      const [owner] = await tx
        .select()
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.userId, input.revokedBy),
          ),
        )
        .for('update')
        .limit(1)
      if (!owner || owner.role !== 'owner' || owner.status !== 'active')
        throw new Error('ASK_SOURCE_NATIVE_OWNER_DENIED')
      await tx
        .update(askSourceNativeConsents)
        .set({
          enabled: false,
          revokedAt: input.at,
          revision: randomUUID(),
        })
        .where(
          and(
            eq(askSourceNativeConsents.workspaceId, input.workspaceId),
            eq(askSourceNativeConsents.connectionId, input.connectionId),
            eq(askSourceNativeConsents.resourceKey, input.resourceKey),
            eq(askSourceNativeConsents.purpose, ASK_SOURCE_NATIVE_PURPOSE),
          ),
        )
      await tx.insert(auditLog).values({
        id: 'audit_' + randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.revokedBy,
        action: 'ASK_SOURCE_NATIVE_REVOKE',
        targetType: 'ask_source_native_resource',
        targetId: input.connectionId + ':' + input.resourceKey,
        at: input.at,
        details: { purpose: ASK_SOURCE_NATIVE_PURPOSE },
      })
    })
  }

  async invalidateRevision(
    input: AskSourceNativeScope & {
      revision: string
      at: string
    },
  ): Promise<boolean> {
    if (
      !isAskSourceNativeResourceKey(input.resourceKey) ||
      !/^[a-f0-9-]{36}$/i.test(input.revision) ||
      !Number.isFinite(Date.parse(input.at))
    )
      throw new Error('ASK_SOURCE_NATIVE_INVALID_REVISION')
    return this.db.transaction(async (tx) => {
      const affected = await tx
        .update(askSourceNativeConsents)
        .set({
          enabled: false,
          revokedAt: input.at,
          revision: randomUUID(),
        })
        .where(
          and(
            eq(askSourceNativeConsents.workspaceId, input.workspaceId),
            eq(askSourceNativeConsents.connectionId, input.connectionId),
            eq(askSourceNativeConsents.resourceKey, input.resourceKey),
            eq(askSourceNativeConsents.purpose, ASK_SOURCE_NATIVE_PURPOSE),
            eq(askSourceNativeConsents.revision, input.revision),
            eq(askSourceNativeConsents.enabled, true),
          ),
        )
        .returning({ revision: askSourceNativeConsents.revision })
      if (affected.length)
        await tx.insert(auditLog).values({
          id: 'audit_' + randomUUID(),
          workspaceId: input.workspaceId,
          actorId: 'system',
          action: 'ASK_SOURCE_NATIVE_INVALIDATED',
          targetType: 'ask_source_native_resource',
          targetId: input.connectionId + ':' + input.resourceKey,
          at: input.at,
          details: { purpose: ASK_SOURCE_NATIVE_PURPOSE },
        })
      return affected.length > 0
    })
  }
}
