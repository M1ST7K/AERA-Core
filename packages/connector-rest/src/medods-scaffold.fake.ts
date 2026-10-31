import { ConnectorError, type ConnectorContext } from '@aera/connector-sdk'
import type {
  MedodsConfig,
  MedodsListRequest,
  MedodsListResult,
  MedodsProjectedRecord,
  MedodsResource,
  MedodsTransport,
} from './medods-scaffold'

const START = Date.parse('2026-01-01T00:00:00.000Z')

/** In-memory MEDODS API V2 seam used only by tests until #248 supplies official wire auth. */
export class FakeMedodsTransport implements MedodsTransport {
  readonly rows = new Map<MedodsResource, MedodsProjectedRecord[]>([
    ['clients', []],
    ['users', []],
    ['clinics', []],
    ['appointments', []],
    ['entry_types', []],
    ['payments', []],
    ['entries', []],
    ['orders', []],
    ['attraction_sources', []],
    ['schedule', []],
  ])
  private clock = START
  private sequence = 0
  private failure: 'rate' | 'network' | null = null

  private authorize(ctx: ConnectorContext) {
    const key = ctx.credentials['apiKey']
    if (key === 'valid') return
    if (key === 'expired') throw new ConnectorError('AUTH_EXPIRED', 'MEDODS test key expired')
    if (key === 'revoked') throw new ConnectorError('AUTH_REVOKED', 'MEDODS test key revoked')
    throw new ConnectorError('AUTH_INVALID', 'MEDODS test key invalid')
  }

  tick(): string {
    this.clock += 1_000
    return new Date(this.clock).toISOString()
  }

  add(resource: MedodsResource, extra: Partial<MedodsProjectedRecord> = {}): MedodsProjectedRecord {
    const at = this.tick()
    const row: MedodsProjectedRecord = {
      id: `${resource}-${++this.sequence}`,
      createdAt: at,
      updatedAt: at,
      ...extra,
    }
    this.rows.get(resource)!.push(row)
    return row
  }

  update(row: MedodsProjectedRecord, extra: Partial<MedodsProjectedRecord> = {}) {
    row.updatedAt = this.tick()
    Object.assign(row, extra)
    return row
  }

  injectRateLimit() {
    this.failure = 'rate'
  }

  injectTransientFailure() {
    this.failure = 'network'
  }

  async probe(ctx: ConnectorContext, config: MedodsConfig): Promise<string> {
    this.authorize(ctx)
    return new URL(config.instanceUrl).host
  }

  async list(
    ctx: ConnectorContext,
    _config: MedodsConfig,
    request: MedodsListRequest,
  ): Promise<MedodsListResult> {
    this.authorize(ctx)
    if (this.failure === 'rate') {
      this.failure = null
      throw new ConnectorError('RATE_LIMITED', 'MEDODS test rate limit', { retryAfterSeconds: 3 })
    }
    if (this.failure === 'network') {
      this.failure = null
      throw new ConnectorError('PROVIDER_UNAVAILABLE', 'MEDODS test transport unavailable')
    }

    const since = request.updatedAfter ? Date.parse(request.updatedAfter) : Number.NEGATIVE_INFINITY
    const all = [...this.rows.get(request.resource)!]
      .filter(
        (row) =>
          !request.updatedAfter || Date.parse(row.updatedAt ?? row.createdAt ?? '') >= since,
      )
      .sort((a, b) => {
        const aa = a.updatedAt ?? a.createdAt ?? ''
        const bb = b.updatedAt ?? b.createdAt ?? ''
        return aa === bb ? a.id.localeCompare(b.id) : aa.localeCompare(bb)
      })
    const records = all.slice(request.offset, request.offset + request.limit)
    return { records, hasMore: request.offset + request.limit < all.length }
  }
}
