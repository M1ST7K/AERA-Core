import {
  AERA_SIGNATURE_HEADER,
  AERA_TIMESTAMP_HEADER,
  ConnectorError,
  signWebhookBody,
  type RawConnectorEvent,
  type WebhookRequest,
} from '@aera/connector-sdk'

export type TokenState = 'valid' | 'expired' | 'revoked'

type StoredRecord = {
  entityType: string
  id: string
  version: number
  updatedAt: string
  deleted: boolean
  data: Record<string, unknown>
}

type ChangeLogEntry = { seq: number; entityType: string; id: string }

/**
 * An in-memory stand-in for a provider API. It deliberately reproduces the failure modes
 * real providers have: expiring tokens, rate limits, flaky 5xx, missed and duplicated
 * webhooks, and out-of-order delivery.
 */
export class FakeProvider {
  readonly accountName: string
  readonly webhookSecret: string
  readonly pageSize: number

  private readonly records = new Map<string, StoredRecord>()
  private readonly changeLog: ChangeLogEntry[] = []
  private readonly tokens = new Map<string, TokenState>()
  private readonly outbox: WebhookRequest[] = []
  private seq = 0
  private rateLimitedCalls = 0
  private transientFailures = 0
  private clock: () => Date

  constructor(options: {
    accountName: string
    webhookSecret?: string
    pageSize?: number
    clock?: () => Date
  }) {
    this.accountName = options.accountName
    this.webhookSecret = options.webhookSecret ?? `whsec_${options.accountName}`
    this.pageSize = options.pageSize ?? 50
    this.clock = options.clock ?? (() => new Date())
  }

  setClock(clock: () => Date): void {
    this.clock = clock
  }

  issueToken(token: string, state: TokenState = 'valid'): void {
    this.tokens.set(token, state)
  }

  authenticate(token: string | undefined): void {
    const state = token ? this.tokens.get(token) : undefined
    if (!state) throw new ConnectorError('AUTH_INVALID', 'Unknown token')
    if (state === 'expired') throw new ConnectorError('AUTH_EXPIRED', 'Token expired')
    if (state === 'revoked') throw new ConnectorError('AUTH_REVOKED', 'Token revoked')
  }

  injectRateLimit(calls = 1): void {
    this.rateLimitedCalls += calls
  }

  injectTransientFailure(calls = 1): void {
    this.transientFailures += calls
  }

  /** Simulates the provider-side network/limit behaviour of a single API call. */
  call(): void {
    if (this.rateLimitedCalls > 0) {
      this.rateLimitedCalls -= 1
      throw new ConnectorError('RATE_LIMITED', 'Too many requests', { retryAfterSeconds: 2 })
    }
    if (this.transientFailures > 0) {
      this.transientFailures -= 1
      throw new ConnectorError('PROVIDER_UNAVAILABLE', 'Upstream 503')
    }
  }

  upsert(
    entityType: string,
    id: string,
    data: Record<string, unknown>,
    options: { at?: string; webhook?: boolean } = {},
  ): StoredRecord {
    const key = `${entityType}:${id}`
    const previous = this.records.get(key)
    const record: StoredRecord = {
      entityType,
      id,
      version: (previous?.version ?? 0) + 1,
      updatedAt: options.at ?? this.clock().toISOString(),
      deleted: false,
      data: { ...previous?.data, ...data },
    }
    this.records.set(key, record)
    this.appendChange(entityType, id)
    if (options.webhook ?? true) this.emitWebhook(record, previous ? 'updated' : 'created')
    return record
  }

  remove(entityType: string, id: string, options: { at?: string; webhook?: boolean } = {}): void {
    const key = `${entityType}:${id}`
    const previous = this.records.get(key)
    if (!previous) return
    const record = {
      ...previous,
      version: previous.version + 1,
      deleted: true,
      updatedAt: options.at ?? this.clock().toISOString(),
    }
    this.records.set(key, record)
    this.appendChange(entityType, id)
    if (options.webhook ?? true) this.emitWebhook(record, 'deleted')
  }

  /** Incremental change feed. Cursor is the last seen change sequence. */
  changesSince(cursor: string | null): {
    events: RawConnectorEvent[]
    nextCursor: string
    hasMore: boolean
  } {
    const after = cursor ? Number(cursor) : 0
    if (!Number.isInteger(after) || after < 0) {
      throw new ConnectorError('SYNC_CURSOR_INVALID', `Invalid cursor ${cursor}`)
    }
    const pending = this.changeLog.filter((c) => c.seq > after)
    const latestPerRecord = new Map<string, ChangeLogEntry>()
    for (const change of pending.slice(0, this.pageSize)) {
      latestPerRecord.set(`${change.entityType}:${change.id}`, change)
    }
    const page = pending.slice(0, this.pageSize)
    const last = page.at(-1)
    return {
      events: [...latestPerRecord.values()].map((c) => this.toEvent(this.get(c.entityType, c.id)!)),
      nextCursor: String(last?.seq ?? after),
      hasMore: pending.length > page.length,
    }
  }

  /** Full-state listing used by reconciliation. Cursor is an offset. */
  snapshot(cursor: string | null): {
    events: RawConnectorEvent[]
    nextCursor: string | null
    hasMore: boolean
  } {
    const offset = cursor ? Number(cursor) : 0
    const all = [...this.records.values()].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    const page = all.slice(offset, offset + this.pageSize)
    const hasMore = offset + page.length < all.length
    return {
      events: page.map((r) => ({
        ...this.toEvent(r),
        eventType: r.deleted ? 'deleted' : 'snapshot',
      })),
      nextCursor: hasMore ? String(offset + page.length) : null,
      hasMore,
    }
  }

  get(entityType: string, id: string): StoredRecord | undefined {
    return this.records.get(`${entityType}:${id}`)
  }

  drainWebhooks(): WebhookRequest[] {
    return this.outbox.splice(0, this.outbox.length)
  }

  get recordCount(): number {
    return this.records.size
  }

  private appendChange(entityType: string, id: string): void {
    this.seq += 1
    this.changeLog.push({ seq: this.seq, entityType, id })
  }

  private toEvent(record: StoredRecord): RawConnectorEvent {
    return {
      providerEntityType: record.entityType,
      providerEntityId: record.id,
      eventType: record.deleted ? 'deleted' : record.version === 1 ? 'created' : 'updated',
      occurredAt: record.updatedAt,
      providerVersion: String(record.version),
      payload: { ...record.data },
    }
  }

  private emitWebhook(record: StoredRecord, kind: 'created' | 'updated' | 'deleted'): void {
    const body = JSON.stringify({
      event_id: `${record.entityType}-${record.id}-v${record.version}`,
      kind,
      entity_type: record.entityType,
      entity_id: record.id,
      version: record.version,
      occurred_at: record.updatedAt,
      data: record.data,
    })
    const receivedAt = this.clock().toISOString()
    const timestamp = String(Math.floor(Date.parse(receivedAt) / 1000))
    this.outbox.push({
      headers: {
        [AERA_SIGNATURE_HEADER]: signWebhookBody(this.webhookSecret, timestamp, body),
        [AERA_TIMESTAMP_HEADER]: timestamp,
      },
      body,
      receivedAt,
    })
  }
}
