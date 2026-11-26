import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import type { WorkspaceRepository } from '@aera/ingestion'

const COLLECTION = 'wazzup-label.messages.v1'
const MAX_STORED = 10_000
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27,40}$/i
/** The recipient.chat_type allowlist from the official Wazzup Label message.add
 * webhook contract. Unknown/future values are ignored, not taken as proof of a
 * live channel. Channel identity and content stay encrypted per tenant.
 * https://wazzup24.com/help/api/webhooks/
 */
const CHAT_TYPES = [
  'whatsapp',
  'whatsgroup',
  'viber',
  'instagram',
  'telegram',
  'telegroup',
  'vk',
  'avito',
  'max',
  'maxgroup',
] as const
export type WazzupLabelChatType = (typeof CHAT_TYPES)[number]
const CHAT = new Set<string>(CHAT_TYPES)

export type WazzupInboundMessage = Readonly<{
  messageId: string
  channelId: string
  chatId: string
  chatType: WazzupLabelChatType
  direction: 'inbound' | 'outbound'
  text: string | null
  timestamp: number
  webhookId: string
  /** An attachment's provider URL (inbound files); absent for text. */
  contentUri?: string | null
  /** The message this one quotes (checklist 21). */
  quotedMessageId?: string | null
  /** Set by message.edit / message.delete (checklist 19, 20). */
  edited?: boolean
  deleted?: boolean
}>

export type WazzupMessageRevision = Readonly<{
  messageId: string
  kind: 'edit' | 'delete'
  text: string | null
  webhookId: string
}>

export class WazzupLabelMessageError extends Error {
  constructor() {
    super('WAZZUP_LABEL_MESSAGE_INVALID')
    this.name = 'WazzupLabelMessageError'
  }
}

function fail(): never {
  throw new WazzupLabelMessageError()
}
function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null
}

/** Strict parsing of the official message.add envelope; no arbitrary JSON is stored. */
export function parseWazzupLabelMessageAdd(
  payload: unknown,
  now: Date,
): readonly WazzupInboundMessage[] {
  const envelope = record(payload)
  const meta = record(envelope?.['meta'])
  const idempotencyKey = meta?.['idempotency_key']
  const timestamp = meta?.['timestamp']
  const events = envelope?.['data']
  if (
    envelope?.['event'] !== 'message.add' ||
    typeof idempotencyKey !== 'string' ||
    !UUID.test(idempotencyKey) ||
    typeof timestamp !== 'number' ||
    !Number.isSafeInteger(timestamp) ||
    timestamp > Math.floor(now.getTime() / 1000) + 300 ||
    timestamp < Math.floor(now.getTime() / 1000) - 30 * 86_400 ||
    !Array.isArray(events) ||
    events.length > 25
  )
    return fail()
  const result: WazzupInboundMessage[] = []
  const seen = new Set<string>()
  for (const event of events) {
    const entry = record(event)
    const recipient = record(entry?.['recipient'])
    // A provider can emit other/future chat types: ignore unsupported
    // channels without treating them as an operational channel or grant.
    const chatType = recipient?.['chat_type']
    if (typeof chatType === 'string' && !CHAT.has(chatType)) continue
    const messageId = entry?.['message_id']
    const channelId = entry?.['channel_id']
    const chatId = recipient?.['chat_id'] ?? entry?.['chat_id']
    const direction = entry?.['direction']
    const text = entry?.['text']
    const sentAt = entry?.['timestamp']
    const contentUri = entry?.['content_uri']
    const quoted = entry?.['quoted_message_id']
    if (
      typeof chatType !== 'string' ||
      !CHAT.has(chatType) ||
      typeof messageId !== 'string' ||
      !UUID.test(messageId) ||
      typeof channelId !== 'string' ||
      !UUID.test(channelId) ||
      typeof chatId !== 'string' ||
      !/^[0-9A-Za-z_.:@-]{1,256}$/.test(chatId) ||
      (direction !== 'inbound' && direction !== 'outbound') ||
      (text !== undefined && (typeof text !== 'string' || text.length > 20_000)) ||
      typeof sentAt !== 'number' ||
      !Number.isSafeInteger(sentAt) ||
      (contentUri != null &&
        (typeof contentUri !== 'string' || !/^https:\/\/\S{1,2000}$/.test(contentUri))) ||
      (quoted != null && (typeof quoted !== 'string' || !UUID.test(quoted))) ||
      seen.has(messageId)
    )
      return fail()
    seen.add(messageId)
    result.push({
      messageId,
      channelId,
      chatId,
      chatType: chatType as WazzupLabelChatType,
      direction,
      text: typeof text === 'string' ? text : null,
      timestamp: sentAt,
      webhookId: idempotencyKey,
      contentUri: typeof contentUri === 'string' ? contentUri : null,
      quotedMessageId: typeof quoted === 'string' ? quoted : null,
    })
  }
  return result
}

/** message.edit and message.delete: which stored message changes and how. */
export function parseWazzupLabelMessageRevision(
  payload: unknown,
  now: Date,
): readonly WazzupMessageRevision[] {
  const envelope = record(payload)
  const event = envelope?.['event']
  const meta = record(envelope?.['meta'])
  const idempotencyKey = meta?.['idempotency_key']
  const timestamp = meta?.['timestamp']
  const events = envelope?.['data']
  if (
    (event !== 'message.edit' && event !== 'message.delete') ||
    typeof idempotencyKey !== 'string' ||
    !UUID.test(idempotencyKey) ||
    typeof timestamp !== 'number' ||
    !Number.isSafeInteger(timestamp) ||
    timestamp > Math.floor(now.getTime() / 1000) + 300 ||
    timestamp < Math.floor(now.getTime() / 1000) - 30 * 86_400 ||
    !Array.isArray(events) ||
    events.length < 1 ||
    events.length > 25
  )
    return fail()
  return events.map((raw) => {
    const entry = record(raw)
    const messageId = entry?.['message_id']
    const text = entry?.['text']
    if (
      typeof messageId !== 'string' ||
      !UUID.test(messageId) ||
      (event === 'message.edit' && (typeof text !== 'string' || text.length > 20_000))
    )
      return fail()
    return {
      messageId,
      kind: event === 'message.edit' ? 'edit' : 'delete',
      text: event === 'message.edit' ? (text as string) : null,
      webhookId: idempotencyKey,
    } as const
  })
}

/**
 * Encrypt every message (including chat ID, phone, text) in the existing tenant
 * repository with connection-bound AAD. A deterministic HMAC document key makes
 * provider delivery retries idempotent and keeps message IDs out of DB indexes.
 */
export class WazzupLabelMessageStore {
  private readonly key: Buffer
  constructor(credentialsKeyBase64: string) {
    const root = Buffer.from(credentialsKeyBase64, 'base64')
    if (root.length !== 32) throw new Error('WAZZUP_LABEL_MESSAGE_KEY_MISSING')
    this.key = createHmac('sha256', root)
      .update('AERA_WAZZUP_LABEL_MESSAGES_AES_256_GCM_V1')
      .digest()
  }
  private id(workspaceId: string, connectionId: string, messageId: string) {
    return createHmac('sha256', this.key)
      .update(JSON.stringify([COLLECTION, workspaceId, connectionId, messageId]))
      .digest('hex')
  }
  private aad(workspaceId: string, connectionId: string, id: string) {
    return Buffer.from(JSON.stringify([COLLECTION, workspaceId, connectionId, id]))
  }
  private seal(workspaceId: string, connectionId: string, id: string, value: WazzupInboundMessage) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(this.aad(workspaceId, connectionId, id))
    const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
    return [
      'v1',
      nonce.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      data.toString('base64url'),
    ].join('.')
  }
  private unseal(
    workspaceId: string,
    connectionId: string,
    id: string,
    secret: string,
  ): WazzupInboundMessage {
    const parts = secret.split('.')
    if (parts.length !== 4 || parts[0] !== 'v1') return fail()
    const iv = Buffer.from(parts[1]!, 'base64url')
    const tag = Buffer.from(parts[2]!, 'base64url')
    if (iv.length !== 12 || tag.length !== 16) return fail()
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv)
    decipher.setAAD(this.aad(workspaceId, connectionId, id))
    decipher.setAuthTag(tag)
    try {
      const result = JSON.parse(
        Buffer.concat([
          decipher.update(Buffer.from(parts[3]!, 'base64url')),
          decipher.final(),
        ]).toString('utf8'),
      ) as WazzupInboundMessage
      if (this.id(workspaceId, connectionId, result.messageId) !== id) return fail()
      return result
    } catch {
      return fail()
    }
  }

  async append(
    repo: WorkspaceRepository,
    connectionId: string,
    events: readonly WazzupInboundMessage[],
    at: Date,
  ): Promise<{ imported: number; duplicates: number }> {
    if (events.length > 25 || !Number.isFinite(at.getTime())) return fail()
    const existing = await repo.listWorkspaceDocuments(COLLECTION)
    const owned = existing.filter((doc) => doc.doc['connectionId'] === connectionId)
    if (owned.length + events.length > MAX_STORED) return fail()
    let imported = 0
    let duplicates = 0
    for (const event of events) {
      const id = this.id(repo.workspaceId, connectionId, event.messageId)
      if (await repo.getWorkspaceDocument(COLLECTION, id)) {
        duplicates++
        continue
      }
      await repo.putWorkspaceDocument({
        workspaceId: repo.workspaceId,
        collection: COLLECTION,
        id,
        doc: {
          connectionId,
          ciphertext: this.seal(repo.workspaceId, connectionId, id, event),
        },
        createdAt: at.toISOString(),
        updatedAt: at.toISOString(),
      })
      imported++
    }
    return { imported, duplicates }
  }

  /**
   * Applies edits and deletions to stored messages. A revision of a message we never stored is
   * ignored (nothing to show); a replay of the same revision changes nothing.
   */
  async revise(
    repo: WorkspaceRepository,
    connectionId: string,
    revisions: readonly WazzupMessageRevision[],
    at: Date,
  ): Promise<number> {
    let changed = 0
    for (const revision of revisions) {
      const id = this.id(repo.workspaceId, connectionId, revision.messageId)
      const doc = await repo.getWorkspaceDocument(COLLECTION, id)
      if (!doc || doc.doc['connectionId'] !== connectionId) continue
      const current = this.unseal(repo.workspaceId, connectionId, id, String(doc.doc['ciphertext']))
      const next: WazzupInboundMessage =
        revision.kind === 'edit'
          ? { ...current, text: revision.text, edited: true }
          : { ...current, text: null, contentUri: null, deleted: true }
      if (
        current.text === next.text &&
        current.deleted === next.deleted &&
        current.edited === next.edited
      )
        continue
      await repo.putWorkspaceDocument({
        ...doc,
        doc: { connectionId, ciphertext: this.seal(repo.workspaceId, connectionId, id, next) },
        updatedAt: at.toISOString(),
      })
      changed++
    }
    return changed
  }

  async list(repo: WorkspaceRepository, connectionId: string, limit = 50, offset = 0) {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > MAX_STORED
    )
      return fail()
    const docs = (await repo.listWorkspaceDocuments(COLLECTION)).filter(
      (doc) => doc.doc['connectionId'] === connectionId,
    )
    return {
      total: docs.length,
      items: docs
        .slice(offset, offset + limit)
        .map((doc) =>
          this.unseal(repo.workspaceId, connectionId, doc.id, String(doc.doc['ciphertext'])),
        ),
    }
  }

  /** Decrypt a tenant's bounded archive once per read. Never duplicate plaintext
   * into a second database table just to satisfy the shared Inbox API. */
  async listAll(repo: WorkspaceRepository, connectionId: string): Promise<WazzupInboundMessage[]> {
    const docs = (await repo.listWorkspaceDocuments(COLLECTION)).filter(
      (doc) => doc.doc['connectionId'] === connectionId,
    )
    if (docs.length > MAX_STORED) return fail()
    return docs.map((doc) =>
      this.unseal(repo.workspaceId, connectionId, doc.id, String(doc.doc['ciphertext'])),
    )
  }

  async clear(repo: WorkspaceRepository, connectionId: string) {
    const docs = (await repo.listWorkspaceDocuments(COLLECTION)).filter(
      (doc) => doc.doc['connectionId'] === connectionId,
    )
    for (const doc of docs) await repo.deleteWorkspaceDocument(COLLECTION, doc.id)
  }
}
