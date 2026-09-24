import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * A real HTTP "business system" for tests and local acceptance runs: bearer / API-key / basic
 * auth, page / offset / cursor pagination, RFC 6750 expired/revoked token challenges, and
 * injectable rate limits and outages. It is a separate process-level server, not a mock of
 * the connector.
 */
export type FixturePagination = 'none' | 'page' | 'offset' | 'cursor'

export type FixtureResource = {
  records: Array<Record<string, unknown>>
  pagination: FixturePagination
  /** Where the array lives in the response; '' returns a bare array. */
  root?: string
}

export type FixtureAuth =
  | { kind: 'bearer'; token: string }
  | { kind: 'api_key_header'; header: string; key: string }
  | { kind: 'basic'; username: string; password: string }

export type RestFixtureOptions = {
  auth: FixtureAuth
  resources: Record<string, FixtureResource>
  host?: string
  port?: number
}

export type RecordedRequest = {
  path: string
  query: Record<string, string>
  headers: IncomingHttpHeaders
}

export type RestFixture = {
  url: string
  port: number
  requests: RecordedRequest[]
  upsert(path: string, record: Record<string, unknown>, idField?: string): void
  injectRateLimit(retryAfterSeconds?: number): void
  injectOutage(): void
  close(): Promise<void>
}

function authorized(
  headers: IncomingHttpHeaders,
  auth: FixtureAuth,
): 'ok' | 'expired' | 'revoked' | 'no' {
  if (auth.kind === 'bearer') {
    const value = headers.authorization ?? ''
    if (value === `Bearer ${auth.token}`) return 'ok'
    if (value === 'Bearer expired-token') return 'expired'
    if (value === 'Bearer revoked-token') return 'revoked'
    return 'no'
  }
  if (auth.kind === 'api_key_header')
    return headers[auth.header.toLowerCase()] === auth.key ? 'ok' : 'no'
  const expected = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`
  return headers.authorization === expected ? 'ok' : 'no'
}

export async function startRestFixture(options: RestFixtureOptions): Promise<RestFixture> {
  const requests: RecordedRequest[] = []
  let rateLimit: number | null = null
  let outage = false

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture')
    requests.push({
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
    })
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/redirect-same') {
      res.writeHead(302, { location: '/v1/customers' })
      res.end()
      return
    }
    if (url.pathname === '/redirect-other') {
      res.writeHead(302, { location: 'https://attacker.example/steal' })
      res.end()
      return
    }
    if (url.pathname === '/huge') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(`[${'"x",'.repeat(2_000_000)}"x"]`)
      return
    }
    if (url.pathname === '/slow') {
      setTimeout(() => json(200, []), 5_000).unref()
      return
    }
    const check = authorized(req.headers, options.auth)
    if (check !== 'ok') {
      const challenge =
        check === 'expired'
          ? 'Bearer error="invalid_token", error_description="The access token expired"'
          : check === 'revoked'
            ? 'Bearer error="invalid_token", error_description="The access token was revoked"'
            : 'Bearer error="invalid_token"'
      json(401, { error: 'unauthorized' }, { 'www-authenticate': challenge })
      return
    }
    if (rateLimit !== null) {
      const seconds = rateLimit
      rateLimit = null
      json(429, { error: 'slow down' }, { 'retry-after': String(seconds) })
      return
    }
    if (outage) {
      outage = false
      json(503, { error: 'maintenance' })
      return
    }
    const resource = options.resources[url.pathname]
    if (!resource) {
      json(404, { error: 'not found' })
      return
    }
    const since = url.searchParams.get('updated_since')
    const all = resource.records.filter(
      (r) => !since || typeof r['updated_at'] !== 'string' || r['updated_at'] >= since,
    )
    let slice = all
    let nextCursor: string | null = null
    const limit = Number(url.searchParams.get('limit') ?? url.searchParams.get('per_page') ?? 50)
    if (resource.pagination === 'page') {
      const page = Number(url.searchParams.get('page') ?? 1)
      slice = all.slice((page - 1) * limit, page * limit)
    } else if (resource.pagination === 'offset') {
      const offset = Number(url.searchParams.get('offset') ?? 0)
      slice = all.slice(offset, offset + limit)
    } else if (resource.pagination === 'cursor') {
      const start = Number(url.searchParams.get('cursor') ?? 0)
      slice = all.slice(start, start + limit)
      nextCursor = start + limit < all.length ? String(start + limit) : null
    }
    const root = resource.root ?? 'data'
    if (root === '') {
      json(200, slice)
      return
    }
    const [outer, ...inner] = root.split('.')
    const records = inner.reduceRight<unknown>((value, key) => ({ [key]: value }), slice)
    json(200, { [outer!]: records, next_cursor: nextCursor, total: all.length })
  })

  await new Promise<void>((resolve) =>
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve),
  )
  const { port } = server.address() as AddressInfo
  return {
    url: `http://${options.host ?? '127.0.0.1'}:${port}`,
    port,
    requests,
    upsert(path, record, idField = 'id') {
      const records = options.resources[path]!.records
      const index = records.findIndex((r) => r[idField] === record[idField])
      if (index === -1) records.push(record)
      else records[index] = record
    },
    injectRateLimit(retryAfterSeconds = 7) {
      rateLimit = retryAfterSeconds
    },
    injectOutage() {
      outage = true
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
