import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import {
  parseWazzupLabelMessageAdd,
  parseWazzupLabelMessageRevision,
} from './wazzup-label-messages'
import {
  parseWazzupLabelChannel,
  parseWazzupLabelDelivery,
  parseWazzupLabelQr,
} from './wazzup-label-event-state'

/**
 * Durable encrypted inbox for authenticated Wazzup Label webhooks.
 *
 * The HTTP path validates and commits ONE document before returning 200.
 * Business work runs independently, and an API restart rescans pending
 * records. Never acknowledge an event before its durable insert.
 */
const COLLECTION = 'wazzup-label.webhook-queue.v1'
const MAX_PENDING_PER_WORKSPACE = 512
const MAX_BATCH = 40
const UUID = /^[a-f0-9-]{8,64}$/i

export type WazzupLabelQueuedEvent = Readonly<{
  connectionId: string
  receivedAt: string
  body: Record<string, unknown>
}>
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export class WazzupLabelQueueError extends Error {
  constructor(readonly reason: 'invalid' | 'saturated' | 'corrupted' = 'invalid') {
    super('WAZZUP_LABEL_WEBHOOK_QUEUE_ERROR')
    this.name = 'WazzupLabelQueueError'
  }
}

export class WazzupLabelWebhookQueue {
  private readonly key: Buffer
  constructor(credentialsKeyBase64: string) {
    const root = Buffer.from(credentialsKeyBase64, 'base64')
    if (root.length !== 32) throw new Error('WAZZUP_LABEL_WEBHOOK_QUEUE_KEY_MISSING')
    this.key = createHmac('sha256', root).update('AERA_WAZZUP_LABEL_WEBHOOK_QUEUE_AES_V1').digest()
  }

  private id(workspace: string, connection: string, key: string) {
    return createHmac('sha256', this.key)
      .update(JSON.stringify([COLLECTION, workspace, connection, key]))
      .digest('hex')
  }
  private aad(workspace: string, connection: string, id: string) {
    return Buffer.from(JSON.stringify([COLLECTION, workspace, connection, id]))
  }
  private seal(workspace: string, connection: string, id: string, body: object) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(this.aad(workspace, connection, id))
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(body)), cipher.final()])
    return [
      'v1',
      nonce.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      encrypted.toString('base64url'),
    ].join('.')
  }
  private open(workspace: string, connection: string, id: string, encrypted: unknown) {
    if (typeof encrypted !== 'string') throw new WazzupLabelQueueError('corrupted')
    const parts = encrypted.split('.')
    if (parts.length !== 4 || parts[0] !== 'v1') throw new WazzupLabelQueueError('corrupted')
    const nonce = Buffer.from(parts[1]!, 'base64url')
    const tag = Buffer.from(parts[2]!, 'base64url')
    if (nonce.length !== 12 || tag.length !== 16) throw new WazzupLabelQueueError('corrupted')
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, nonce)
      decipher.setAAD(this.aad(workspace, connection, id))
      decipher.setAuthTag(tag)
      const obj: unknown = JSON.parse(
        Buffer.concat([
          decipher.update(Buffer.from(parts[3]!, 'base64url')),
          decipher.final(),
        ]).toString('utf8'),
      )
      if (!record(obj)) throw new Error('Not an event')
      return obj
    } catch {
      throw new WazzupLabelQueueError('corrupted')
    }
  }

  private verifiedKey(body: Record<string, unknown>, at: Date): string {
    const event = body['event']
    try {
      if (event === 'message.add') parseWazzupLabelMessageAdd(body, at)
      else if (event === 'message.status_update') parseWazzupLabelDelivery(body, at)
      else if (event === 'channel.status_update') parseWazzupLabelChannel(body, at)
      else if (event === 'channel.qr_update') parseWazzupLabelQr(body, at)
      else if (event === 'message.edit' || event === 'message.delete')
        parseWazzupLabelMessageRevision(body, at)
      else throw new Error('Unsupported webhook')
    } catch {
      throw new WazzupLabelQueueError()
    }
    const meta = body['meta']
    const key = record(meta) ? meta['idempotency_key'] : undefined
    if (typeof key !== 'string' || !UUID.test(key)) throw new WazzupLabelQueueError()
    return key
  }

  /** Call under per-connection DB lock after authenticating the webhook secret. */
  async accept(
    repo: WorkspaceRepository,
    connectionId: string,
    body: Record<string, unknown>,
    at: Date,
  ) {
    const key = this.verifiedKey(body, at)
    const id = this.id(repo.workspaceId, connectionId, key)
    // The provider idempotency key must not silently suppress a DIFFERENT
    // payload. Store only a keyed digest (no plaintext PII) for exact retries.
    const digest = createHmac('sha256', this.key).update(JSON.stringify(body)).digest('hex')
    const prior = await repo.getWorkspaceDocument(COLLECTION, id)
    if (prior) {
      if (
        prior.doc['connectionId'] !== connectionId ||
        typeof prior.doc['fingerprint'] !== 'string'
      )
        throw new WazzupLabelQueueError('corrupted')
      if (prior.doc['fingerprint'] !== digest) throw new WazzupLabelQueueError('invalid')
      return false
    }
    const pending = await repo.listWorkspaceDocuments(COLLECTION)
    if (pending.length >= MAX_PENDING_PER_WORKSPACE) throw new WazzupLabelQueueError('saturated')
    const when = at.toISOString()
    await repo.putWorkspaceDocument({
      workspaceId: repo.workspaceId,
      collection: COLLECTION,
      id,
      doc: {
        connectionId,
        fingerprint: digest,
        ciphertext: this.seal(repo.workspaceId, connectionId, id, body),
      },
      createdAt: when,
      updatedAt: when,
    })
    return true
  }

  async pendingConnections(repo: WorkspaceRepository): Promise<string[]> {
    const pending = await repo.listWorkspaceDocuments(COLLECTION)
    return [
      ...new Set(
        pending
          .map((row) => row.doc['connectionId'])
          .filter(
            (id): id is string => typeof id === 'string' && /^conn_[A-Za-z0-9_-]{3,128}$/.test(id),
          ),
      ),
    ]
  }

  /** Only a successful idempotent business commit permits deletion from queue. */
  async drain(
    repo: WorkspaceRepository,
    connectionId: string,
    apply: (event: WazzupLabelQueuedEvent) => Promise<void>,
    limit = MAX_BATCH,
  ): Promise<number> {
    const docs = (await repo.listWorkspaceDocuments(COLLECTION))
      .filter((doc) => doc.doc['connectionId'] === connectionId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit)
    let processed = 0
    for (const doc of docs) {
      const body = this.open(repo.workspaceId, connectionId, doc.id, doc.doc['ciphertext'])
      const receivedAt = doc.createdAt
      const key = this.verifiedKey(body, new Date(receivedAt))
      if (this.id(repo.workspaceId, connectionId, key) !== doc.id)
        throw new WazzupLabelQueueError('corrupted')
      await apply({ connectionId, receivedAt, body })
      await repo.deleteWorkspaceDocument(COLLECTION, doc.id)
      processed++
    }
    return processed
  }

  async clear(repo: WorkspaceRepository, connectionId: string) {
    for (const doc of await repo.listWorkspaceDocuments(COLLECTION)) {
      if (doc.doc['connectionId'] === connectionId)
        await repo.deleteWorkspaceDocument(COLLECTION, doc.id)
    }
  }
}

/** Periodic crash recovery + bounded in-process wakeups; all jobs are durable in DB. */
export function startWazzupLabelWebhookRunner(
  runtime: IntegrationRuntime,
  queue: WazzupLabelWebhookQueue,
  process: (workspaceId: string, connectionId: string) => Promise<number>,
  logFailure: (reason: string) => void = () => undefined,
) {
  const pending = new Set<string>()
  let active = false
  let stopped = false
  let current: Promise<void> = Promise.resolve()
  const wake = () => {
    if (active || stopped) return
    current = (async () => {
      active = true
      try {
        while (pending.size && !stopped) {
          const key = pending.values().next().value as string
          pending.delete(key)
          const boundary = key.indexOf('\u0000')
          if (boundary < 0) continue
          const workspaceId = key.slice(0, boundary)
          const connectionId = key.slice(boundary + 1)
          try {
            const done = await process(workspaceId, connectionId)
            // Drain batches until the durable queue is empty, but yield to
            // other workspaces between batches.
            if (done >= MAX_BATCH) pending.add(key)
          } catch {
            logFailure('WAZZUP_LABEL_QUEUE_PROCESS_RETRY')
          }
        }
      } finally {
        active = false
      }
    })()
  }
  const notify = (workspaceId: string, connectionId: string) => {
    if (stopped) return
    pending.add(workspaceId + '\u0000' + connectionId)
    setImmediate(wake)
  }
  const recover = async () => {
    if (stopped) return
    try {
      for (const workspaceId of await runtime.store.listWorkspaceIds()) {
        if (stopped) break
        const repo = await runtime.store.forWorkspace(workspaceId)
        for (const conn of await queue.pendingConnections(repo)) notify(workspaceId, conn)
      }
    } catch {
      logFailure('WAZZUP_LABEL_QUEUE_RECOVERY_RETRY')
    }
  }
  const timer = setInterval(() => void recover(), 60_000)
  timer.unref()
  void recover()
  return {
    notify,
    stop: async () => {
      stopped = true
      clearInterval(timer)
      await current
    },
  }
}
