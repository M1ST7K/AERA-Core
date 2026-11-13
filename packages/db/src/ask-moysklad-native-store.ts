import { randomUUID } from 'node:crypto'
import { and, eq, gt, isNull, ne } from 'drizzle-orm'
import {
  askMoyskladNativeConsents,
  auditLog,
  connections,
  moyskladReadConsents,
  moyskladReadObjects,
  workspaceMemberships,
  workspaces,
} from './schema'
import {
  MoyskladReadCipher,
  moyskladArchiveConsentCollection,
  moyskladArchivePositionsKey,
} from './moysklad-read-store'
import type { AeraDatabase } from './store'

/**
 * Curated provider-native TOP-LEVEL scalar keys. Dynamic fields, arbitrary
 * JSON paths, nested contacts/credentials/metadata and attachments are NOT
 * approved by an API caller, even if they exist in encrypted storage.
 *
 * The numbers are the provider's original values, not verified AERA money or
 * normalized inventory. Never infer currency, taxes, paid sales, or stock from
 * these fields alone.
 */
export const ASK_MOYSKLAD_NATIVE_FIELDS = [
  'id',
  'name',
  'code',
  'externalCode',
  'article',
  'description',
  'created',
  'updated',
  'moment',
  'archived',
  'published',
  'sum',
  'quantity',
  'price',
  'discount',
  'vat',
  'stock',
  'reserve',
  'inTransit',
  'minimumBalance',
  'purchasePrice',
  'salePrice',
  'retailPrice',
  'assortmentId',
] as const
export type AskMoyskladNativeField = (typeof ASK_MOYSKLAD_NATIVE_FIELDS)[number]
const FIELD_SET = new Set<string>(ASK_MOYSKLAD_NATIVE_FIELDS)
const COLLECTION = /^[a-z][a-z0-9]{1,39}$/
const PROVIDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_FIELDS = 24
const MAX_DAYS = 30
const PURPOSE = 'first_party_answer' as const

export type AskMoyskladNativeScope = {
  workspaceId: string
  connectionId: string
  collection: string
}
export type AskMoyskladNativeGrant = AskMoyskladNativeScope & {
  fields: AskMoyskladNativeField[]
  approvedAt: string
  expiresAt: string
  archiveApprovedAt: string
  revision: string
  purpose: typeof PURPOSE
}
export type AskMoyskladNativeRow = {
  connectionId: string
  collection: string
  documentId: string | null
  providerId: string
  storedSeenAt: string
  fields: Partial<Record<AskMoyskladNativeField, string | number | boolean | null>>
  unavailableFields: AskMoyskladNativeField[]
  provenance: 'encrypted_moysklad_archive'
  providerPermissionsVerified: false
  providerSnapshotComplete: false
  modelDisclosureAllowed: false
  outputLimitedToFirstPartyOwner: true
}

export function validAskMoyskladNativeFields(fields: unknown): fields is AskMoyskladNativeField[] {
  return (
    Array.isArray(fields) &&
    fields.length > 0 &&
    fields.length <= MAX_FIELDS &&
    new Set(fields).size === fields.length &&
    fields.every((field) => typeof field === 'string' && FIELD_SET.has(field))
  )
}

function validScope(scope: AskMoyskladNativeScope): boolean {
  return Boolean(
    scope.workspaceId &&
    scope.workspaceId.length <= 128 &&
    scope.connectionId &&
    scope.connectionId.length <= 128 &&
    COLLECTION.test(scope.collection),
  )
}

function isMoyskladConnection(
  connection:
    Pick<typeof connections.$inferSelect, 'config' | 'providerKey' | 'status'> | undefined,
): boolean {
  const config = connection?.config
  if (
    !connection ||
    connection.status === 'disconnected' ||
    connection.providerKey !== 'rest-api' ||
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config)
  )
    return false
  const data = config as Record<string, unknown>
  return (
    data['template'] === 'moysklad' && data['baseUrl'] === 'https://api.moysklad.ru/api/remap/1.2'
  )
}

function isActiveArchive(
  archive: typeof moyskladReadConsents.$inferSelect | undefined,
  collection: string,
  at: string,
): boolean {
  return Boolean(
    archive &&
    archive.enabled &&
    archive.revokedAt === null &&
    Date.parse(archive.expiresAt) > Date.parse(at) &&
    archive.collections.includes(collection),
  )
}

const NATIVE_URL =
  /^https:\/\/api\.moysklad\.ru\/api\/remap\/1\.2\/entity\/(?:product|variant|service|bundle)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
function assortmentId(record: Record<string, unknown>): string | null {
  const assortment = record['assortment']
  if (!assortment || typeof assortment !== 'object' || Array.isArray(assortment)) return null
  const meta = (assortment as Record<string, unknown>)['meta']
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  const href = (meta as Record<string, unknown>)['href']
  return typeof href === 'string' && href.length <= 300
    ? (NATIVE_URL.exec(href)?.[1]?.toLowerCase() ?? null)
    : null
}

/** Never return raw nested JSON, meta hrefs, hidden fields, secrets or identifiers. */
function projectNativeScalar(
  raw: Record<string, unknown>,
  field: AskMoyskladNativeField,
): string | number | boolean | null {
  if (field === 'assortmentId') return assortmentId(raw)
  const value = raw[field]
  if (typeof value === 'string')
    return value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
      ? value
      : null
  if (typeof value === 'number')
    return Number.isFinite(value) && Math.abs(value) <= 1_000_000_000_000_000 ? value : null
  if (typeof value === 'boolean') return value
  return null
}

/**
 * The first-party native grant can be created ONLY while the independent
 * encrypted-archive consent is active. Archive renewal invalidates the old
 * grant via archiveApprovedAt; revocation purges the ciphertext upstream.
 */
export class DrizzleAskMoyskladNativeStore {
  constructor(
    private readonly db: AeraDatabase,
    private readonly cipher: MoyskladReadCipher,
  ) {}

  async grant(
    input: AskMoyskladNativeScope & {
      approvedBy: string
      approvedAt: string
      expiresAt: string
      fields: AskMoyskladNativeField[]
    },
  ): Promise<AskMoyskladNativeGrant> {
    const at = Date.parse(input.approvedAt)
    const expires = Date.parse(input.expiresAt)
    if (
      !validScope(input) ||
      !input.approvedBy ||
      input.approvedBy.length > 128 ||
      !validAskMoyskladNativeFields(input.fields) ||
      !Number.isFinite(at) ||
      !Number.isFinite(expires) ||
      expires <= at ||
      expires - at > MAX_DAYS * 86_400_000
    )
      throw new Error('ASK_MOYSKLAD_NATIVE_INVALID_CONSENT')
    const revision = randomUUID()
    let archiveApprovedAt: string | null = null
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
        throw new Error('ASK_NATIVE_OWNER_PERMISSION_DENIED')
      const [workspace] = await tx
        .select({ status: workspaces.status })
        .from(workspaces)
        .where(eq(workspaces.id, input.workspaceId))
        .limit(1)
      if (workspace?.status !== 'active') throw new Error('ASK_NATIVE_WORKSPACE_INACTIVE')
      const [connection] = await tx
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.id, input.connectionId),
            eq(connections.workspaceId, input.workspaceId),
          ),
        )
        .limit(1)
      if (!isMoyskladConnection(connection)) throw new Error('ASK_NATIVE_PROVIDER_IDENTITY_INVALID')
      const [archive] = await tx
        .select()
        .from(moyskladReadConsents)
        .where(
          and(
            eq(moyskladReadConsents.workspaceId, input.workspaceId),
            eq(moyskladReadConsents.connectionId, input.connectionId),
          ),
        )
        .for('update')
        .limit(1)
      if (
        !isActiveArchive(archive, input.collection, input.approvedAt) ||
        expires > Date.parse(archive!.expiresAt)
      )
        throw new Error('ASK_NATIVE_ARCHIVE_CONSENT_REQUIRED')
      archiveApprovedAt = new Date(archive!.approvedAt).toISOString()
      await tx
        .insert(askMoyskladNativeConsents)
        .values({
          workspaceId: input.workspaceId,
          connectionId: input.connectionId,
          collection: input.collection,
          purpose: PURPOSE,
          fields: input.fields,
          approvedBy: input.approvedBy,
          approvedAt: input.approvedAt,
          expiresAt: input.expiresAt,
          archiveApprovedAt,
          revision,
          enabled: true,
          revokedAt: null,
        })
        .onConflictDoUpdate({
          target: [
            askMoyskladNativeConsents.workspaceId,
            askMoyskladNativeConsents.connectionId,
            askMoyskladNativeConsents.collection,
            askMoyskladNativeConsents.purpose,
          ],
          set: {
            fields: input.fields,
            approvedBy: input.approvedBy,
            approvedAt: input.approvedAt,
            expiresAt: input.expiresAt,
            archiveApprovedAt,
            revision,
            enabled: true,
            revokedAt: null,
          },
        })
      await tx.insert(auditLog).values({
        id: 'audit_' + randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.approvedBy,
        action: 'ASK_NATIVE_FIELD_GRANT',
        targetType: 'ask_native_moysklad_collection',
        targetId: input.connectionId + ':' + input.collection,
        at: input.approvedAt,
        details: { purpose: PURPOSE, fieldCount: input.fields.length },
      })
    })
    return {
      workspaceId: input.workspaceId,
      connectionId: input.connectionId,
      collection: input.collection,
      fields: [...input.fields],
      approvedAt: input.approvedAt,
      expiresAt: input.expiresAt,
      archiveApprovedAt: archiveApprovedAt!,
      revision,
      purpose: PURPOSE,
    }
  }

  /** Active grant evidence only. Never returns an encrypted or decrypted row. */
  async grantSummary(
    input: AskMoyskladNativeScope & { at: string },
  ): Promise<AskMoyskladNativeGrant | null> {
    if (!validScope(input) || !Number.isFinite(Date.parse(input.at))) return null
    const [result] = await this.db
      .select({
        fields: askMoyskladNativeConsents.fields,
        approvedAt: askMoyskladNativeConsents.approvedAt,
        expiresAt: askMoyskladNativeConsents.expiresAt,
        archiveApprovedAt: askMoyskladNativeConsents.archiveApprovedAt,
        revision: askMoyskladNativeConsents.revision,
        archiveEnabled: moyskladReadConsents.enabled,
        archiveRevokedAt: moyskladReadConsents.revokedAt,
        archiveExpiresAt: moyskladReadConsents.expiresAt,
        archiveCollections: moyskladReadConsents.collections,
        currentArchiveApprovedAt: moyskladReadConsents.approvedAt,
        providerKey: connections.providerKey,
        config: connections.config,
        status: connections.status,
      })
      .from(askMoyskladNativeConsents)
      .innerJoin(
        moyskladReadConsents,
        and(
          eq(moyskladReadConsents.workspaceId, askMoyskladNativeConsents.workspaceId),
          eq(moyskladReadConsents.connectionId, askMoyskladNativeConsents.connectionId),
        ),
      )
      .innerJoin(
        connections,
        and(
          eq(connections.id, askMoyskladNativeConsents.connectionId),
          eq(connections.workspaceId, askMoyskladNativeConsents.workspaceId),
          ne(connections.status, 'disconnected'),
        ),
      )
      .innerJoin(
        workspaceMemberships,
        and(
          eq(workspaceMemberships.workspaceId, askMoyskladNativeConsents.workspaceId),
          eq(workspaceMemberships.userId, askMoyskladNativeConsents.approvedBy),
          eq(workspaceMemberships.role, 'owner'),
          eq(workspaceMemberships.status, 'active'),
        ),
      )
      .innerJoin(
        workspaces,
        and(
          eq(workspaces.id, askMoyskladNativeConsents.workspaceId),
          eq(workspaces.status, 'active'),
        ),
      )
      .where(
        and(
          eq(askMoyskladNativeConsents.workspaceId, input.workspaceId),
          eq(askMoyskladNativeConsents.connectionId, input.connectionId),
          eq(askMoyskladNativeConsents.collection, input.collection),
          eq(askMoyskladNativeConsents.purpose, PURPOSE),
          eq(askMoyskladNativeConsents.enabled, true),
          isNull(askMoyskladNativeConsents.revokedAt),
          gt(askMoyskladNativeConsents.expiresAt, input.at),
        ),
      )
      .limit(1)
    if (
      !result ||
      !isMoyskladConnection({
        providerKey: result.providerKey,
        config: result.config,
        status: result.status,
      }) ||
      !validAskMoyskladNativeFields(result.fields) ||
      !result.archiveEnabled ||
      result.archiveRevokedAt !== null ||
      Date.parse(result.archiveExpiresAt) <= Date.parse(input.at) ||
      !result.archiveCollections.includes(input.collection) ||
      Date.parse(result.currentArchiveApprovedAt) !== Date.parse(result.archiveApprovedAt)
    )
      return null
    return {
      workspaceId: input.workspaceId,
      connectionId: input.connectionId,
      collection: input.collection,
      fields: result.fields,
      approvedAt: new Date(result.approvedAt).toISOString(),
      expiresAt: new Date(result.expiresAt).toISOString(),
      archiveApprovedAt: new Date(result.archiveApprovedAt).toISOString(),
      revision: result.revision,
      purpose: PURPOSE,
    }
  }

  async revoke(
    input: AskMoyskladNativeScope & {
      revokedBy: string
      at: string
    },
  ): Promise<void> {
    if (!validScope(input) || !Number.isFinite(Date.parse(input.at)))
      throw new Error('ASK_NATIVE_REVOKE_INVALID')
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
        throw new Error('ASK_NATIVE_OWNER_PERMISSION_DENIED')
      await tx
        .update(askMoyskladNativeConsents)
        .set({
          enabled: false,
          revokedAt: input.at,
          revision: randomUUID(),
        })
        .where(
          and(
            eq(askMoyskladNativeConsents.workspaceId, input.workspaceId),
            eq(askMoyskladNativeConsents.connectionId, input.connectionId),
            eq(askMoyskladNativeConsents.collection, input.collection),
            eq(askMoyskladNativeConsents.purpose, PURPOSE),
          ),
        )
      await tx.insert(auditLog).values({
        id: 'audit_' + randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.revokedBy,
        action: 'ASK_NATIVE_FIELD_REVOKE',
        targetType: 'ask_native_moysklad_collection',
        targetId: input.connectionId + ':' + input.collection,
        at: input.at,
        details: { purpose: PURPOSE },
      })
    })
  }

  /** An idempotent, revision-locked compensating revoke after session change. */
  async invalidateRevision(
    input: AskMoyskladNativeScope & {
      revision: string
      at: string
    },
  ): Promise<boolean> {
    if (
      !validScope(input) ||
      !/^[a-f0-9-]{36}$/i.test(input.revision) ||
      !Number.isFinite(Date.parse(input.at))
    )
      throw new Error('ASK_NATIVE_REVISION_INVALID')
    return this.db.transaction(async (tx) => {
      const affected = await tx
        .update(askMoyskladNativeConsents)
        .set({
          enabled: false,
          revokedAt: input.at,
          revision: randomUUID(),
        })
        .where(
          and(
            eq(askMoyskladNativeConsents.workspaceId, input.workspaceId),
            eq(askMoyskladNativeConsents.connectionId, input.connectionId),
            eq(askMoyskladNativeConsents.collection, input.collection),
            eq(askMoyskladNativeConsents.purpose, PURPOSE),
            eq(askMoyskladNativeConsents.revision, input.revision),
            eq(askMoyskladNativeConsents.enabled, true),
          ),
        )
        .returning({ revision: askMoyskladNativeConsents.revision })
      if (affected.length)
        await tx.insert(auditLog).values({
          id: 'audit_' + randomUUID(),
          workspaceId: input.workspaceId,
          actorId: 'system',
          action: 'ASK_NATIVE_FIELD_INVALIDATED',
          targetType: 'ask_native_moysklad_collection',
          targetId: input.connectionId + ':' + input.collection,
          at: input.at,
          details: { purpose: PURPOSE },
        })
      return affected.length > 0
    })
  }

  async inspect(
    input: AskMoyskladNativeScope & {
      actorId: string
      providerId: string
      documentId?: string
      fields: AskMoyskladNativeField[]
      at: string
    },
  ): Promise<AskMoyskladNativeRow | null> {
    if (
      !validScope(input) ||
      !input.actorId ||
      input.actorId.length > 128 ||
      !PROVIDER_ID.test(input.providerId) ||
      (input.documentId && !PROVIDER_ID.test(input.documentId)) ||
      !validAskMoyskladNativeFields(input.fields) ||
      !Number.isFinite(Date.parse(input.at))
    )
      return null
    const permittedOwner = async () => {
      const [owner] = await this.db
        .select({
          role: workspaceMemberships.role,
          status: workspaceMemberships.status,
        })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.userId, input.actorId),
          ),
        )
        .limit(1)
      return owner?.role === 'owner' && owner.status === 'active'
    }
    if (!(await permittedOwner())) return null
    const grant = await this.grantSummary(input)
    if (!grant || input.fields.some((field) => !grant.fields.includes(field))) return null
    const storageCollection = input.documentId
      ? moyskladArchivePositionsKey(input.collection, input.documentId)
      : input.collection
    if (
      !storageCollection ||
      moyskladArchiveConsentCollection(storageCollection) !== input.collection
    )
      return null
    const [object] = await this.db
      .select({
        iv: moyskladReadObjects.iv,
        authTag: moyskladReadObjects.authTag,
        ciphertext: moyskladReadObjects.ciphertext,
        payloadHash: moyskladReadObjects.payloadHash,
        seenAt: moyskladReadObjects.seenAt,
      })
      .from(moyskladReadObjects)
      .where(
        and(
          eq(moyskladReadObjects.workspaceId, input.workspaceId),
          eq(moyskladReadObjects.connectionId, input.connectionId),
          eq(moyskladReadObjects.collection, storageCollection),
          eq(moyskladReadObjects.providerId, input.providerId.toLowerCase()),
          isNull(moyskladReadObjects.deletedAt),
        ),
      )
      .limit(1)
    if (!object) return null
    const raw = this.cipher.open(
      {
        workspaceId: input.workspaceId,
        connectionId: input.connectionId,
        collection: storageCollection,
        providerId: input.providerId.toLowerCase(),
      },
      object,
    )
    if (raw['id'] !== input.providerId.toLowerCase()) return null
    const fields: AskMoyskladNativeRow['fields'] = {}
    const unavailableFields: AskMoyskladNativeField[] = []
    for (const field of input.fields) {
      const value = projectNativeScalar(raw, field)
      if (value === null) unavailableFields.push(field)
      fields[field] = value
    }
    const latest = await this.grantSummary({ ...input, at: new Date().toISOString() })
    if (
      !(await permittedOwner()) ||
      !latest ||
      latest.revision !== grant.revision ||
      latest.archiveApprovedAt !== grant.archiveApprovedAt ||
      input.fields.some((field) => !latest.fields.includes(field))
    )
      return null
    // A native plaintext field read must be durably audited BEFORE returning
    // data. The audit never stores values, field names, secrets or raw JSON.
    await this.db.insert(auditLog).values({
      id: 'audit_' + randomUUID(),
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      action: 'ASK_NATIVE_FIELD_READ',
      targetType: 'ask_native_moysklad_collection',
      targetId: input.connectionId + ':' + input.collection,
      at: new Date().toISOString(),
      details: {
        purpose: PURPOSE,
        fieldCount: input.fields.length,
        positions: input.documentId !== undefined,
      },
    })
    return {
      connectionId: input.connectionId,
      collection: input.collection,
      documentId: input.documentId?.toLowerCase() ?? null,
      providerId: input.providerId.toLowerCase(),
      storedSeenAt: new Date(object.seenAt).toISOString(),
      fields,
      unavailableFields,
      provenance: 'encrypted_moysklad_archive',
      providerPermissionsVerified: false,
      providerSnapshotComplete: false,
      modelDisclosureAllowed: false,
      outputLimitedToFirstPartyOwner: true,
    }
  }
}
