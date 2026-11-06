import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { stableStringify } from '@aera/connector-sdk'
import { and, asc, eq, gt, isNull, lt, lte, ne } from 'drizzle-orm'
import { connections } from './schema'
import { externalWriteEvents, externalWriteProposals } from './external-write-schema'
import type { AeraDatabase } from './store'

export type ExternalWriteKind = 'create' | 'update' | 'delete' | 'send' | 'transition'
type JsonObject = Record<string, unknown>

export type PreparedExternalWrite = {
  workspaceId: string
  actorId: string
  connectionId: string
  providerKey: string
  operation: ExternalWriteKind
  targetId: string
  /** Trusted provider revision/ETag loaded by a server-owned adapter. */
  providerVersion: string
  /** Only trusted server adapters may supply these; never a model or client-supplied write. */
  providerRequest: JsonObject
  preview: JsonObject
  now: string
  canWriteWorkspace: boolean
  providerHasWritePermission: boolean
  providerTargetResolved: boolean
}
export type ExternalWriteClaim = {
  proposalId: string
  workspaceId: string
  actorId: string
  connectionId: string
  providerKey: string
  operation: ExternalWriteKind
  targetId: string
  providerVersion: string
  exactPayloadHash: string
  now: string
  canWriteWorkspace: boolean
  providerHasWritePermission: boolean
  providerVersionMatches: boolean
  sessionActive: boolean
  workspaceActive: boolean
}
export type ExternalWritePrepared = {
  proposalId: string
  exactPayloadHash: string
  expiresAt: string
}
export type ExternalWritePresented = ExternalWritePrepared & { preview: JsonObject }

/**
 * No network requests and no mutation adapters. This store is the durable, workspace-scoped
 * authority required *before* a future action executor may be enabled.
 *
 * Never create a proposal from an LLM text or accept an approval flag in a client payload.
 * The caller MUST re-authorize workspace, actor and provider rights on each call.
 */
export class DrizzleExternalWriteApprovalStore {
  private readonly key: Buffer
  constructor(private readonly db: AeraDatabase, keyBase64: string) {
    this.key = Buffer.from(keyBase64, 'base64')
    if (this.key.length !== 32) throw new Error('External write vault requires a 32-byte key')
  }

  private validTime(at: string): boolean {
    return Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at
  }
  private seal(value: JsonObject, workspace: string, connection: string, id: string, role: string) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(Buffer.from([workspace, connection, id, role].join(':')))
    const ciphertext = Buffer.concat([
      cipher.update(stableStringify(value), 'utf8'),
      cipher.final(),
    ])
    return {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
  }
  private unseal(
    values: { iv: string; tag: string; ciphertext: string },
    workspace: string,
    connection: string,
    id: string,
    role: string,
  ): JsonObject {
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(values.iv, 'base64'))
    decipher.setAAD(Buffer.from([workspace, connection, id, role].join(':')))
    decipher.setAuthTag(Buffer.from(values.tag, 'base64'))
    const plain = Buffer.concat([
      decipher.update(Buffer.from(values.ciphertext, 'base64')),
      decipher.final(),
    ])
    return JSON.parse(plain.toString('utf8')) as JsonObject
  }

  async prepare(input: PreparedExternalWrite): Promise<ExternalWritePrepared> {
    if (
      !input.canWriteWorkspace || !input.providerHasWritePermission || !input.providerTargetResolved ||
      !this.validTime(input.now) || !input.providerKey || !input.actorId ||
      !input.connectionId || !input.workspaceId || !input.targetId || !input.providerVersion ||
      !['create', 'update', 'delete', 'send', 'transition'].includes(input.operation) ||
      !input.providerRequest || Array.isArray(input.providerRequest) ||
      !input.preview || Array.isArray(input.preview)
    ) throw new Error('EXTERNAL_WRITE_PREPARE_DENIED')

    const requestJson = stableStringify(input.providerRequest)
    const previewJson = stableStringify(input.preview)
    if (requestJson.length > 16_384 || previewJson.length > 16_384)
      throw new Error('EXTERNAL_WRITE_PREVIEW_TOO_LARGE')

    const [connection] = await this.db.select({
      id: connections.id, providerKey: connections.providerKey,
      config: connections.config, status: connections.status,
    }).from(connections)
      .where(and(eq(connections.id, input.connectionId), eq(connections.workspaceId, input.workspaceId)))
      .limit(1)
    const configuredProvider = connection?.providerKey === 'rest-api'
      ? (connection.config as { template?: unknown }).template
      : connection?.providerKey
    if (!connection || connection.status === 'disconnected' ||
        configuredProvider !== input.providerKey)
      throw new Error('EXTERNAL_WRITE_CONNECTION_MISMATCH')

    const id = randomUUID()
    const expiresAt = new Date(Date.parse(input.now) + 5 * 60_000).toISOString()
    const exactPayloadHash = createHash('sha256')
      .update(stableStringify({
        workspaceId: input.workspaceId, connectionId: input.connectionId,
        providerKey: input.providerKey, operation: input.operation, targetId: input.targetId,
        providerVersion: input.providerVersion, request: input.providerRequest,
      }))
      .digest('hex')
    const preview = this.seal(input.preview, input.workspaceId, input.connectionId, id, 'preview')
    const request = this.seal(input.providerRequest, input.workspaceId, input.connectionId, id, 'request')
    await this.db.transaction(async (tx) => {
      await tx.insert(externalWriteProposals).values({
        id, workspaceId: input.workspaceId, actorId: input.actorId,
        connectionId: input.connectionId, providerKey: input.providerKey,
        operation: input.operation, targetId: input.targetId,
        providerVersion: input.providerVersion, exactPayloadHash,
        previewIv: preview.iv, previewTag: preview.tag, previewCiphertext: preview.ciphertext,
        requestIv: request.iv, requestTag: request.tag, requestCiphertext: request.ciphertext,
        createdAt: input.now, expiresAt,
      })
      await tx.insert(externalWriteEvents).values({
        id: randomUUID(), workspaceId: input.workspaceId, proposalId: id,
        actorId: input.actorId, event: 'prepared', occurredAt: input.now,
      })
    })
    return { proposalId: id, exactPayloadHash, expiresAt }
  }

  /**
   * Server returns decrypted preview ONLY to its author. A separate later authenticated call
   * must explicitly confirm its digest. Presenting a preview never approves or executes a write.
   */
  async present(proposalId: string, workspaceId: string, actorId: string, at: string):
    Promise<ExternalWritePresented | null> {
    if (!this.validTime(at)) return null
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(externalWriteProposals)
        .where(and(
          eq(externalWriteProposals.id, proposalId),
          eq(externalWriteProposals.workspaceId, workspaceId),
          eq(externalWriteProposals.actorId, actorId),
          eq(externalWriteProposals.state, 'draft'),
          gt(externalWriteProposals.expiresAt, at),
          lte(externalWriteProposals.createdAt, at),
        )).limit(1)
      if (!row) return null
      const preview = this.unseal(
        { iv: row.previewIv, tag: row.previewTag, ciphertext: row.previewCiphertext },
        workspaceId, row.connectionId, row.id, 'preview',
      )
      const updated = await tx.update(externalWriteProposals)
        .set({ state: 'pending', presentedAt: at })
        .where(and(
          eq(externalWriteProposals.id, proposalId),
          eq(externalWriteProposals.workspaceId, workspaceId),
          eq(externalWriteProposals.actorId, actorId),
          eq(externalWriteProposals.state, 'draft'),
        )).returning({ id: externalWriteProposals.id })
      if (!updated.length) return null
      await tx.insert(externalWriteEvents).values({
        id: randomUUID(), workspaceId, proposalId, actorId, event: 'presented', occurredAt: at,
      })
      return { proposalId, exactPayloadHash: row.exactPayloadHash,
        expiresAt: new Date(row.expiresAt).toISOString(), preview }
    })
  }

  /** Consent is separate from preview. Recheck session/RBAC before calling this method. */
  async confirm(input: {
    proposalId: string; workspaceId: string; actorId: string; exactPayloadHash: string;
    at: string; sessionActive: boolean; canWriteWorkspace: boolean;
  }): Promise<boolean> {
    if (!input.sessionActive || !input.canWriteWorkspace || !this.validTime(input.at)) return false
    return this.db.transaction(async (tx) => {
      const rows = await tx.update(externalWriteProposals)
        .set({ state: 'approved', confirmedAt: input.at })
        .where(and(
          eq(externalWriteProposals.id, input.proposalId),
          eq(externalWriteProposals.workspaceId, input.workspaceId),
          eq(externalWriteProposals.actorId, input.actorId),
          eq(externalWriteProposals.exactPayloadHash, input.exactPayloadHash),
          eq(externalWriteProposals.state, 'pending'),
          lt(externalWriteProposals.presentedAt, input.at),
          gt(externalWriteProposals.expiresAt, input.at),
        )).returning({ id: externalWriteProposals.id })
      if (!rows.length) return false
      await tx.insert(externalWriteEvents).values({
        id: randomUUID(), workspaceId: input.workspaceId, proposalId: input.proposalId,
        actorId: input.actorId, event: 'confirmed', occurredAt: input.at,
      })
      return true
    })
  }

  /**
   * Atomic, single-use claim. Every field, live provider revision, permission and session must
   * match. A lost network response leaves this claimed, NEVER retried blindly.
   */
  async claim(input: ExternalWriteClaim): Promise<{ request: JsonObject; proposalId: string } | null> {
    if (
      !input.canWriteWorkspace || !input.providerHasWritePermission ||
      !input.providerVersionMatches || !input.sessionActive || !input.workspaceActive ||
      !this.validTime(input.now)
    ) return null
    return this.db.transaction(async (tx) => {
      const [connection] = await tx.select({ id: connections.id })
        .from(connections).where(and(
          eq(connections.id, input.connectionId),
          eq(connections.workspaceId, input.workspaceId),
          ne(connections.status, 'disconnected'),
        )).limit(1)
      if (!connection) return null
      const rows = await tx.update(externalWriteProposals)
        .set({ state: 'claimed', claimedAt: input.now })
        .where(and(
          eq(externalWriteProposals.id, input.proposalId),
          eq(externalWriteProposals.workspaceId, input.workspaceId),
          eq(externalWriteProposals.actorId, input.actorId),
          eq(externalWriteProposals.connectionId, input.connectionId),
          eq(externalWriteProposals.providerKey, input.providerKey),
          eq(externalWriteProposals.operation, input.operation),
          eq(externalWriteProposals.targetId, input.targetId),
          eq(externalWriteProposals.providerVersion, input.providerVersion),
          eq(externalWriteProposals.exactPayloadHash, input.exactPayloadHash),
          eq(externalWriteProposals.state, 'approved'),
          isNull(externalWriteProposals.claimedAt),
          gt(externalWriteProposals.expiresAt, input.now),
          lte(externalWriteProposals.confirmedAt, input.now),
        )).returning()
      const row = rows[0]
      if (!row) return null
      const request = this.unseal(
        { iv: row.requestIv, tag: row.requestTag, ciphertext: row.requestCiphertext },
        input.workspaceId, input.connectionId, row.id, 'request',
      )
      await tx.insert(externalWriteEvents).values({
        id: randomUUID(), workspaceId: input.workspaceId, proposalId: input.proposalId,
        actorId: input.actorId, event: 'claimed', occurredAt: input.now,
      })
      return { request, proposalId: row.id }
    })
  }

  async finish(input: {
    proposalId: string; workspaceId: string; actorId: string;
    at: string; outcome: 'succeeded' | 'failed' | 'unknown';
    providerReference?: string; outcomeCode?: string;
  }): Promise<boolean> {
    if (!this.validTime(input.at)) return false
    return this.db.transaction(async (tx) => {
      const rows = await tx.update(externalWriteProposals)
        .set({
          state: input.outcome, finishedAt: input.at,
          providerReference: input.providerReference ?? null,
          outcomeCode: input.outcomeCode ?? null,
        })
        .where(and(
          eq(externalWriteProposals.id, input.proposalId),
          eq(externalWriteProposals.workspaceId, input.workspaceId),
          eq(externalWriteProposals.actorId, input.actorId),
          eq(externalWriteProposals.state, 'claimed'),
          lte(externalWriteProposals.claimedAt, input.at),
        )).returning({ id: externalWriteProposals.id })
      if (!rows.length) return false
      await tx.insert(externalWriteEvents).values({
        id: randomUUID(), workspaceId: input.workspaceId, proposalId: input.proposalId,
        actorId: input.actorId, event: input.outcome, occurredAt: input.at,
      })
      return true
    })
  }

  async reject(input: {
    proposalId: string; workspaceId: string; actorId: string; at: string;
  }): Promise<boolean> {
    if (!this.validTime(input.at)) return false
    return this.db.transaction(async (tx) => {
      const rows = await tx.update(externalWriteProposals).set({ state: 'rejected' })
        .where(and(
          eq(externalWriteProposals.id, input.proposalId),
          eq(externalWriteProposals.workspaceId, input.workspaceId),
          eq(externalWriteProposals.actorId, input.actorId),
          eq(externalWriteProposals.state, 'pending'),
          gt(externalWriteProposals.expiresAt, input.at),
        )).returning({ id: externalWriteProposals.id })
      if (!rows.length) return false
      await tx.insert(externalWriteEvents).values({
        id: randomUUID(), workspaceId: input.workspaceId, proposalId: input.proposalId,
        actorId: input.actorId, event: 'rejected', occurredAt: input.at,
      })
      return true
    })
  }

  async audit(workspaceId: string, proposalId: string) {
    return this.db.select({
      event: externalWriteEvents.event, occurredAt: externalWriteEvents.occurredAt,
      actorId: externalWriteEvents.actorId,
    }).from(externalWriteEvents).where(and(
      eq(externalWriteEvents.workspaceId, workspaceId),
      eq(externalWriteEvents.proposalId, proposalId),
    )).orderBy(asc(externalWriteEvents.occurredAt), asc(externalWriteEvents.id))
  }
}
