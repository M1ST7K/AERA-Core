import { ConnectorError, type ConnectorContext } from '@aera/connector-sdk'
import {
  RENOVATIO_RESOURCES,
  type RenovatioConfig,
  type RenovatioListRequest,
  type RenovatioListResult,
  type RenovatioProjectedRecord,
  type RenovatioResource,
  type RenovatioTransport,
} from './renovatio-scaffold'

const START = Date.parse('2026-01-01T00:00:00.000Z')

/** In-memory provider seam. It models AERA's projected contract, not Renovatio's undocumented wire body. */
export class FakeRenovatioTransport implements RenovatioTransport {
  readonly rows = new Map<RenovatioResource, RenovatioProjectedRecord[]>(
    RENOVATIO_RESOURCES.map((resource) => [resource, []]),
  )
  private clock = START
  private sequence = 0
  private failure: 'rate' | 'network' | null = null

  private authorize(ctx: ConnectorContext) {
    const key = ctx.credentials['apiKey']
    if (key === 'valid') return
    if (key === 'expired')
      throw new ConnectorError('AUTH_EXPIRED', 'Renovatio test API key expired')
    if (key === 'revoked')
      throw new ConnectorError('AUTH_REVOKED', 'Renovatio test API key revoked')
    throw new ConnectorError('AUTH_INVALID', 'Renovatio test API key invalid')
  }

  tick(): string {
    this.clock += 1_000
    return new Date(this.clock).toISOString()
  }

  add(
    resource: RenovatioResource,
    extra: Partial<RenovatioProjectedRecord> = {},
  ): RenovatioProjectedRecord {
    const at = this.tick()
    const record: RenovatioProjectedRecord = {
      id: `${resource}-${++this.sequence}`,
      createdAt: at,
      updatedAt: at,
      ...extra,
    }
    this.rows.get(resource)!.push(record)
    return record
  }

  update(record: RenovatioProjectedRecord, extra: Partial<RenovatioProjectedRecord> = {}) {
    record.updatedAt = this.tick()
    Object.assign(record, extra)
    return record
  }

  injectRateLimit() {
    this.failure = 'rate'
  }

  injectTransientFailure() {
    this.failure = 'network'
  }

  async probe(ctx: ConnectorContext, config: RenovatioConfig): Promise<string> {
    this.authorize(ctx)
    return new URL(config.baseUrl).host
  }

  async list(
    ctx: ConnectorContext,
    _config: RenovatioConfig,
    request: RenovatioListRequest,
  ): Promise<RenovatioListResult> {
    this.authorize(ctx)
    if (this.failure === 'rate') {
      this.failure = null
      throw new ConnectorError('RATE_LIMITED', 'Renovatio rate limit reached', {
        retryAfterSeconds: 1,
      })
    }
    if (this.failure === 'network') {
      this.failure = null
      throw new ConnectorError('PROVIDER_UNAVAILABLE', 'Renovatio transport unavailable')
    }

    const since = request.updatedAfter
      ? Date.parse(request.updatedAfter)
      : Number.NEGATIVE_INFINITY
    const all = [...this.rows.get(request.resource)!]
      .filter((row) => {
        if (!request.updatedAfter) return true
        const at = row.updatedAt ?? row.createdAt
        return !!at && Date.parse(at) >= since
      })
      .sort((a, b) => {
        const aa = a.updatedAt ?? a.createdAt ?? ''
        const bb = b.updatedAt ?? b.createdAt ?? ''
        return aa === bb ? a.id.localeCompare(b.id) : aa.localeCompare(bb)
      })
    const records = all.slice(request.offset, request.offset + request.limit)
    return { records, hasMore: request.offset + request.limit < all.length }
  }
}
