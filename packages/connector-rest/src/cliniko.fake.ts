import { RestHttpError, type JsonResponse, type SafeRequest } from './http'

export type FakeClinikoRow = Record<string, unknown> & {
  id: string
  created_at: string
  updated_at: string
}

const START = Date.parse('2026-01-01T00:00:00.000Z')
const ROOTS = ['businesses', 'practitioners', 'appointment_types', 'bookings'] as const
export type FakeClinikoResource = (typeof ROOTS)[number]

export class FakeCliniko {
  readonly rows = new Map<FakeClinikoResource, FakeClinikoRow[]>(ROOTS.map((r) => [r, []]))
  readonly requests: SafeRequest[] = []
  private clock = START
  private sequence = 0
  private failure: 'rate' | 'network' | null = null

  tick(): string {
    this.clock += 1_000
    return new Date(this.clock).toISOString()
  }

  add(resource: FakeClinikoResource, extra: Record<string, unknown> = {}): FakeClinikoRow {
    const at = this.tick()
    const row: FakeClinikoRow = {
      id: String(++this.sequence),
      created_at: at,
      updated_at: at,
      ...extra,
    }
    this.rows.get(resource)!.push(row)
    return row
  }

  update(row: FakeClinikoRow, extra: Record<string, unknown> = {}): FakeClinikoRow {
    row.updated_at = this.tick()
    Object.assign(row, extra)
    return row
  }

  injectRateLimit() {
    this.failure = 'rate'
  }

  injectTransientFailure() {
    this.failure = 'network'
  }

  private authKey(request: SafeRequest): string {
    const raw = request.headers['Authorization'] ?? request.headers['authorization'] ?? ''
    if (typeof raw !== 'string' || !raw.startsWith('Basic ')) return ''
    try {
      const decoded = Buffer.from(raw.slice(6), 'base64').toString('utf8')
      return decoded.endsWith(':') ? decoded.slice(0, -1) : ''
    } catch {
      return ''
    }
  }

  transport = async (request: SafeRequest): Promise<JsonResponse> => {
    this.requests.push(request)
    if (this.failure === 'network') {
      this.failure = null
      throw new RestHttpError('NETWORK')
    }

    const key = this.authKey(request)
    const challenge = key.startsWith('expired-')
      ? 'expired'
      : key.startsWith('revoked-')
        ? 'revoked'
        : key.startsWith('valid-')
          ? null
          : 'invalid'
    if (challenge)
      return {
        status: 401,
        headers: { 'www-authenticate': `Basic error="${challenge}"` },
        body: null,
        bytes: 0,
        durationMs: 1,
      }

    if (this.failure === 'rate') {
      this.failure = null
      return {
        status: 429,
        headers: { 'x-ratelimit-reset': String(Math.floor(START / 1000) + 120) },
        body: null,
        bytes: 0,
        durationMs: 1,
      }
    }

    const resource = ROOTS.find((r) => request.url.pathname === `/v1/${r}`)
    if (!resource) return this.ok({})
    const page = Number(request.url.searchParams.get('page') ?? '1')
    const perPage = Number(request.url.searchParams.get('per_page') ?? '100')
    const filter = request.url.searchParams.getAll('q[]').find((q) => q.startsWith('updated_at:>'))
    const since = filter
      ? Date.parse(filter.slice('updated_at:>'.length).replace(/^=/, ''))
      : Number.NEGATIVE_INFINITY
    const all = [...this.rows.get(resource)!]
      .filter((row) => Date.parse(row.updated_at) >= since)
      .sort((a, b) =>
        a.updated_at === b.updated_at
          ? a.id.localeCompare(b.id)
          : a.updated_at.localeCompare(b.updated_at),
      )
    const start = (page - 1) * perPage
    const listed = all.slice(start, start + perPage)
    const body: Record<string, unknown> = { [resource]: listed, total_entries: all.length }
    body['links'] = {
      self: request.url.toString(),
      previous: page > 1 ? this.pageUrl(request.url, page - 1) : null,
      next: start + perPage < all.length ? this.pageUrl(request.url, page + 1) : null,
    }
    return this.ok(body)
  }

  private pageUrl(url: URL, page: number): string {
    const next = new URL(url)
    next.searchParams.set('page', String(page))
    return next.toString()
  }

  private ok(body: unknown): JsonResponse {
    return { status: 200, headers: {}, body, bytes: 1, durationMs: 1 }
  }
}

export function clinikoLink(shard: string, collection: string, id: string): Record<string, unknown> {
  return { links: { self: `https://api.${shard}.cliniko.com/v1/${collection}/${id}` } }
}
