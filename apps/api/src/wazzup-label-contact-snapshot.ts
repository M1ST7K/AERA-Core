import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { WazzupContact } from './wazzup-label-contacts-import'

const COLLECTION = 'wazzup-label.contacts.v1'
const MANIFEST_COLLECTION = 'wazzup-label.sync.v1'
const MANIFEST_ID = 'latest'
const MAX_DOCUMENTS = 2_000

/**
 * Existing tenant-scoped workspace_documents are used to avoid a new
 * non-atomic credential/connection migration. PII is *encrypted*, never
 * written to workspace_documents in plaintext. Manifest is written LAST,
 * so no partially fetched snapshot is represented as synced.
 *
 * This is a customer-consented Wazzup *contacts* snapshot, not WhatsApp chat
 * history. Only the authenticated owner's route may call list.
 */
export class WazzupLabelContactSnapshot {
  private readonly key: Buffer

  constructor(credentialsKeyBase64: string) {
    const root = Buffer.from(credentialsKeyBase64, 'base64')
    if (root.length !== 32) throw new Error('WAZZUP_CONTACT_KEY_MISSING')
    this.key = createHmac('sha256', root).update('AERA_WAZZUP_LABEL_CONTACT_DOCUMENT_V1').digest()
  }

  private associated(workspaceId: string, id: string): Buffer {
    return Buffer.from(JSON.stringify([COLLECTION, workspaceId, id]), 'utf8')
  }

  private storageId(workspaceId: string, generation: string, providerId: string): string {
    // A contact identifier is personal data and is NEVER a plaintext document key.
    return createHmac('sha256', this.key)
      .update(JSON.stringify([COLLECTION, workspaceId, generation, providerId]))
      .digest('hex')
  }

  private seal(workspaceId: string, documentId: string, contact: WazzupContact): string {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(this.associated(workspaceId, documentId))
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(contact), 'utf8'),
      cipher.final(),
    ])
    return [
      'v1',
      nonce.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      encrypted.toString('base64url'),
    ].join('.')
  }

  private open(workspaceId: string, id: string, envelope: string): WazzupContact {
    const parts = envelope.split('.')
    if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('WAZZUP_CONTACT_ENVELOPE_INVALID')
    const nonce = Buffer.from(parts[1]!, 'base64url')
    const tag = Buffer.from(parts[2]!, 'base64url')
    if (nonce.length !== 12 || tag.length !== 16) throw new Error('WAZZUP_CONTACT_ENVELOPE_INVALID')
    const decipher = createDecipheriv('aes-256-gcm', this.key, nonce)
    decipher.setAAD(this.associated(workspaceId, id))
    decipher.setAuthTag(tag)
    const contact: unknown = JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(parts[3]!, 'base64url')),
        decipher.final(),
      ]).toString('utf8'),
    )
    if (
      !contact ||
      typeof contact !== 'object' ||
      typeof (contact as { id?: unknown }).id !== 'string' ||
      !(contact as { id: string }).id
    )
      throw new Error('WAZZUP_CONTACT_ENVELOPE_INVALID')
    return contact as WazzupContact
  }

  async save(
    repo: WorkspaceRepository,
    contacts: readonly WazzupContact[],
    at: Date,
  ): Promise<{ count: number; syncAt: string }> {
    if (contacts.length > MAX_DOCUMENTS || !Number.isFinite(at.getTime()))
      throw new Error('WAZZUP_CONTACT_SNAPSHOT_INVALID')
    const workspaceId = repo.workspaceId
    const old = await this.manifest(repo)
    const providerIds = contacts.map((contact) => contact.id)
    if (
      providerIds.some((id) => !id || id.length > 256) ||
      new Set(providerIds).size !== providerIds.length
    )
      throw new Error('WAZZUP_CONTACT_SNAPSHOT_INVALID')
    const generation = randomBytes(16).toString('hex')
    const ids = providerIds.map((id) => this.storageId(workspaceId, generation, id))
    const stamp = at.toISOString()
    const written: string[] = []
    try {
      for (let index = 0; index < contacts.length; index++) {
        const contact = contacts[index]!
        const documentId = ids[index]!
        await repo.putWorkspaceDocument({
          workspaceId,
          collection: COLLECTION,
          id: documentId,
          doc: { ciphertext: this.seal(workspaceId, documentId, contact) },
          createdAt: stamp,
          updatedAt: stamp,
        })
        written.push(documentId)
      }
    } catch {
      // A partial snapshot must not overwrite the previous published generation.
      for (const id of written)
        await repo.deleteWorkspaceDocument(COLLECTION, id).catch(() => false)
      throw new Error('WAZZUP_CONTACT_SNAPSHOT_FAILED')
    }
    // This single tenant-scoped write is the authorization boundary for reads:
    // an incomplete attempt never becomes the published manifest.
    await repo.putWorkspaceDocument({
      workspaceId,
      collection: MANIFEST_COLLECTION,
      id: MANIFEST_ID,
      doc: { ids, syncAt: stamp, count: ids.length },
      createdAt: stamp,
      updatedAt: stamp,
    })
    for (const obsolete of old?.ids ?? []) {
      await repo.deleteWorkspaceDocument(COLLECTION, obsolete)
    }
    return { count: ids.length, syncAt: stamp }
  }

  private async manifest(repo: WorkspaceRepository) {
    const doc = await repo.getWorkspaceDocument(MANIFEST_COLLECTION, MANIFEST_ID)
    const ids = doc?.doc['ids']
    const syncAt = doc?.doc['syncAt']
    if (!doc) return null
    if (
      !Array.isArray(ids) ||
      ids.length > MAX_DOCUMENTS ||
      ids.some((id) => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) ||
      new Set(ids).size !== ids.length ||
      typeof syncAt !== 'string' ||
      !Number.isFinite(Date.parse(syncAt))
    )
      throw new Error('WAZZUP_CONTACT_MANIFEST_INVALID')
    return { ids: ids as string[], syncAt }
  }

  async list(
    repo: WorkspaceRepository,
    limit = 50,
    offset = 0,
  ): Promise<{ items: readonly WazzupContact[]; total: number; syncAt: string | null }> {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > MAX_DOCUMENTS
    )
      throw new Error('WAZZUP_CONTACT_PAGE_INVALID')
    const manifest = await this.manifest(repo)
    if (!manifest) return { items: [], total: 0, syncAt: null }
    const docs = await Promise.all(
      manifest.ids.slice(offset, offset + limit).map(async (id) => {
        const entry = await repo.getWorkspaceDocument(COLLECTION, id)
        const envelope = entry?.doc['ciphertext']
        if (typeof envelope !== 'string') throw new Error('WAZZUP_CONTACT_SNAPSHOT_CORRUPTED')
        return this.open(repo.workspaceId, id, envelope)
      }),
    )
    return { items: docs, total: manifest.ids.length, syncAt: manifest.syncAt }
  }

  async clear(repo: WorkspaceRepository): Promise<void> {
    const manifest = await this.manifest(repo)
    // First revoke visibility of all private data.
    await repo.deleteWorkspaceDocument(MANIFEST_COLLECTION, MANIFEST_ID)
    for (const id of manifest?.ids ?? []) await repo.deleteWorkspaceDocument(COLLECTION, id)
  }
}
