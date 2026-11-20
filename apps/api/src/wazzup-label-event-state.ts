import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import type { WorkspaceRepository } from '@aera/ingestion'

/**
 * Tenant-encrypted, connection-bound receipt of Wazzup Label delivery and
 * channel-status notifications. Never claim provider delivery from 202 queued.
 * Out-of-order message statuses are retained until message.add arrives.
 */
const DELIVERY = 'wazzup-label.delivery.v1'
const CHANNEL = 'wazzup-label.channel-status.v1'
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27,40}$/i
const MESSAGE_STATUSES = ['accepted', 'sent', 'delivered', 'read', 'failed'] as const
const CHANNEL_STATUSES = ['active', 'init', 'disabled'] as const
export type WazzupDeliveryStatus = (typeof MESSAGE_STATUSES)[number]
export type WazzupChannelStatus = (typeof CHANNEL_STATUSES)[number]
export type DeliveryUpdate = Readonly<{
  messageId: string | null
  requestId: string | null
  status: WazzupDeliveryStatus
  reason: string | null
  webhookId: string
  timestamp: number
}>
export type ChannelUpdate = Readonly<{
  channelId: string
  status: WazzupChannelStatus
  reason: string | null
  webhookId: string
  timestamp: number
}>
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export class WazzupLabelEventError extends Error {
  constructor() {
    super('WAZZUP_LABEL_EVENT_INVALID')
    this.name = 'WazzupLabelEventError'
  }
}
function fail(): never { throw new WazzupLabelEventError() }
function envelope(value: unknown, event: string, now: Date): {
  data: readonly unknown[]; idempotencyKey: string; timestamp: number
} {
  if (!isRecord(value) || value['event'] !== event || !isRecord(value['meta']))
    return fail()
  const meta = value['meta']
  const key = meta['idempotency_key']
  const timestamp = meta['timestamp']
  const data = value['data']
  if (typeof key !== 'string' || !UUID.test(key) ||
      typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) ||
      timestamp > Math.floor(now.getTime() / 1000) + 300 ||
      timestamp < Math.floor(now.getTime() / 1000) - 30 * 86400 ||
      !Array.isArray(data) || data.length < 1 || data.length > 25)
    return fail()
  return { data, idempotencyKey: key, timestamp }
}
export function parseWazzupLabelDelivery(value: unknown, now: Date): readonly DeliveryUpdate[] {
  const { data, idempotencyKey, timestamp } = envelope(value, 'message.status_update', now)
  const dedup = new Set<string>()
  return data.map((entry) => {
    if (!isRecord(entry)) return fail()
    const messageId = entry['message_id']
    const requestId = entry['request_id']
    const status = entry['status']
    const reason = entry['reason']
    if ((messageId !== null && (typeof messageId !== 'string' || !UUID.test(messageId))) ||
        (requestId !== null && (typeof requestId !== 'string' || !UUID.test(requestId))) ||
        (messageId === null && requestId === null) ||
        !MESSAGE_STATUSES.includes(status as WazzupDeliveryStatus) ||
        (reason !== null && (typeof reason !== 'string' || reason.length > 200)) ||
        (status !== 'failed' && reason !== null))
      return fail()
    const key = String(messageId ?? 'request:' + requestId)
    if (dedup.has(key)) return fail()
    dedup.add(key)
    return {
      messageId: messageId as string | null, requestId: requestId as string | null,
      status: status as WazzupDeliveryStatus, reason: reason as string | null,
      webhookId: idempotencyKey, timestamp,
    }
  })
}
export function parseWazzupLabelChannel(value: unknown, now: Date): readonly ChannelUpdate[] {
  const { data, idempotencyKey, timestamp } = envelope(value, 'channel.status_update', now)
  const dedup = new Set<string>()
  return data.map((entry) => {
    if (!isRecord(entry)) return fail()
    const channelId = entry['channel_id']
    const status = entry['status']
    const reason = entry['reason']
    if (typeof channelId !== 'string' || !UUID.test(channelId) ||
        !CHANNEL_STATUSES.includes(status as WazzupChannelStatus) ||
        (reason !== null && (typeof reason !== 'string' || reason.length > 200)) ||
        (status === 'active' && reason !== null) ||
        dedup.has(channelId))
      return fail()
    dedup.add(channelId)
    return {
      channelId, status: status as WazzupChannelStatus,
      reason: reason as string | null, webhookId: idempotencyKey, timestamp,
    }
  })
}

type Stored = Readonly<{ webhookId: string; timestamp: number }>
export class WazzupLabelEventStore {
  private readonly key: Buffer
  constructor(credentialsKeyBase64: string) {
    const root = Buffer.from(credentialsKeyBase64, 'base64')
    if (root.length !== 32) throw new Error('WAZZUP_LABEL_EVENT_KEY_MISSING')
    this.key = createHmac('sha256', root).update('AERA_WAZZUP_LABEL_EVENT_AES_256_GCM_V1').digest()
  }
  private id(collection: string, workspace: string, connection: string, identity: string) {
    return createHmac('sha256', this.key)
      .update(JSON.stringify([collection, workspace, connection, identity])).digest('hex')
  }
  private aad(collection: string, workspace: string, connection: string, id: string) {
    return Buffer.from(JSON.stringify([collection, workspace, connection, id]))
  }
  private seal(collection: string, workspace: string, connection: string, id: string, payload: object) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(this.aad(collection, workspace, connection, id))
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()])
    return ['v1', nonce.toString('base64url'), cipher.getAuthTag().toString('base64url'),
      ciphertext.toString('base64url')].join('.')
  }
  private open(collection: string, workspace: string, connection: string, id: string, encrypted: unknown) {
    if (typeof encrypted !== 'string') return fail()
    const parts = encrypted.split('.')
    if (parts.length !== 4 || parts[0] !== 'v1') return fail()
    const nonce = Buffer.from(parts[1]!, 'base64url')
    const tag = Buffer.from(parts[2]!, 'base64url')
    if (nonce.length !== 12 || tag.length !== 16) return fail()
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, nonce)
      decipher.setAAD(this.aad(collection, workspace, connection, id))
      decipher.setAuthTag(tag)
      const result: unknown = JSON.parse(Buffer.concat([
        decipher.update(Buffer.from(parts[3]!, 'base64url')), decipher.final(),
      ]).toString('utf8'))
      if (!isRecord(result)) return fail()
      return result
    } catch { return fail() }
  }
  private async save<T extends Stored>(
    repo: WorkspaceRepository, connectionId: string, collection: string,
    identity: (item: T) => string, values: readonly T[], at: Date,
  ) {
    if (!Number.isFinite(at.getTime()) || values.length > 25) return fail()
    for (const value of values) {
      const id = this.id(collection, repo.workspaceId, connectionId, identity(value))
      const old = await repo.getWorkspaceDocument(collection, id)
      let persisted: T = value
      if (old) {
        const parsed = this.open(collection, repo.workspaceId, connectionId, id, old.doc['ciphertext'])
        const previousTimestamp = parsed['timestamp']
        // Retries and out-of-order events cannot downgrade delivered/read.
        if (typeof previousTimestamp !== 'number' || previousTimestamp > value.timestamp)
          continue
        if (collection === DELIVERY && typeof parsed['requestId'] === 'string') {
          const incoming = value as DeliveryUpdate
          if (incoming.requestId === null) {
            // Later message-only status must not erase an earlier signed
            // requestId/messageId bridge used for safe delivery correlation.
            persisted = { ...value, requestId: parsed['requestId'] } as T
          } else if (incoming.requestId !== parsed['requestId']) {
            return fail()
          }
        }
        if (previousTimestamp === value.timestamp) {
          if (collection === CHANNEL && parsed['webhookId'] === value.webhookId) continue
          if (collection === DELIVERY) {
            const priority = (v: unknown) => MESSAGE_STATUSES.indexOf(v as WazzupDeliveryStatus)
            const updated = value as DeliveryUpdate
            const olderRequest = parsed['requestId']
            // Preserve an independently attested requestId linkage even if
            // the provider emits the same status in the same second.
            if (typeof olderRequest === 'string' && updated.requestId &&
                olderRequest !== updated.requestId) return fail()
            const newLink = olderRequest === null && typeof updated.requestId === 'string'
            if (priority(parsed['status']) >= priority(updated.status) && !newLink) continue
          }
        }
      }
      await repo.putWorkspaceDocument({
        workspaceId: repo.workspaceId, collection, id,
        doc: { connectionId, ciphertext: this.seal(collection, repo.workspaceId, connectionId, id, persisted) },
        createdAt: old?.createdAt ?? at.toISOString(), updatedAt: at.toISOString(),
      })
    }
  }
  async delivery(repo: WorkspaceRepository, connectionId: string, values: readonly DeliveryUpdate[], at: Date) {
    return this.save(repo, connectionId, DELIVERY,
      (value) => value.messageId ?? 'request:' + value.requestId, values, at)
  }
  async channels(repo: WorkspaceRepository, connectionId: string, values: readonly ChannelUpdate[], at: Date) {
    return this.save(repo, connectionId, CHANNEL, (value) => value.channelId, values, at)
  }
  async deliveryByMessage(repo: WorkspaceRepository, connectionId: string) {
    const docs = await repo.listWorkspaceDocuments(DELIVERY)
    const entries: DeliveryUpdate[] = []
    for (const doc of docs.filter((item) => item.doc['connectionId'] === connectionId)) {
      const value = this.open(DELIVERY, repo.workspaceId, connectionId, doc.id, doc.doc['ciphertext'])
      const message = value['messageId']
      const request = value['requestId']
      const status = value['status']
      const timestamp = value['timestamp']
      if ((message !== null && (typeof message !== 'string' || !UUID.test(message))) ||
          (request !== null && (typeof request !== 'string' || !UUID.test(request))) ||
          (message === null && request === null) ||
          !MESSAGE_STATUSES.includes(status as WazzupDeliveryStatus) ||
          typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp))
        return fail()
      const identity = message ?? 'request:' + request
      if (this.id(DELIVERY, repo.workspaceId, connectionId, String(identity)) !== doc.id)
        return fail()
      entries.push(value as DeliveryUpdate)
    }
    // Only a Wazzup-signed event with BOTH identifiers can correlate a
    // request-only status to a specific message. Ambiguous request IDs are
    // deliberately never linked to multiple messages.
    const links = new Map<string, string | null>()
    for (const entry of entries) {
      if (!entry.requestId || !entry.messageId) continue
      if (links.has(entry.requestId) && links.get(entry.requestId) !== entry.messageId)
        links.set(entry.requestId, null)
      else if (!links.has(entry.requestId)) links.set(entry.requestId, entry.messageId)
    }
    const latest = new Map<string, { status: WazzupDeliveryStatus; timestamp: number }>()
    const priority = (status: WazzupDeliveryStatus) => MESSAGE_STATUSES.indexOf(status)
    for (const entry of entries) {
      const messageId = entry.messageId ??
        (entry.requestId ? links.get(entry.requestId) : null)
      if (!messageId) continue
      const prior = latest.get(messageId)
      if (!prior || entry.timestamp > prior.timestamp ||
          (entry.timestamp === prior.timestamp && priority(entry.status) > priority(prior.status)))
        latest.set(messageId, { status: entry.status, timestamp: entry.timestamp })
    }
    return new Map([...latest].map(([messageId, data]) => [messageId, data.status]))
  }
  /** Per-provider-channel state; never infer it from account-level healthy. */
  async channelStatuses(repo: WorkspaceRepository, connectionId: string): Promise<Map<string, WazzupChannelStatus>> {
    const result = new Map<string, WazzupChannelStatus>()
    for (const doc of await repo.listWorkspaceDocuments(CHANNEL)) {
      if (doc.doc['connectionId'] !== connectionId) continue
      const value = this.open(CHANNEL, repo.workspaceId, connectionId, doc.id, doc.doc['ciphertext'])
      const id = value['channelId']
      if (typeof id !== 'string' || !UUID.test(id) ||
          !CHANNEL_STATUSES.includes(value['status'] as WazzupChannelStatus) ||
          this.id(CHANNEL, repo.workspaceId, connectionId, id) !== doc.id)
        return fail()
      result.set(id, value['status'] as WazzupChannelStatus)
    }
    return result
  }
  async clear(repo: WorkspaceRepository, connectionId: string) {
    for (const collection of [DELIVERY, CHANNEL]) {
      const docs = await repo.listWorkspaceDocuments(collection)
      for (const doc of docs.filter((item) => item.doc['connectionId'] === connectionId))
        await repo.deleteWorkspaceDocument(collection, doc.id)
    }
  }
}
