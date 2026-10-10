import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseRestConfig, parseRestSecrets, secretFieldsFor, type RestConfig } from './config'
import { createRestClient, createRestConnector, type RestTransport } from './connector'
import { parseTimestamp } from './extract'
import { safeGetJson, type SafeRequest } from './http'
import { formatInstant, renderTemplate } from './template'

type Seen = { method: string; url: URL; headers: Record<string, string>; body: unknown }

/** Records every request and answers from a handler; no network. */
function fakeTransport(handler: (req: Seen) => { status?: number; body: unknown }) {
  const seen: Seen[] = []
  const transport: RestTransport = async (request: SafeRequest) => {
    const req: Seen = {
      method: request.method ?? 'GET',
      url: request.url,
      headers: { ...request.headers },
      body: request.body ? JSON.parse(request.body) : undefined,
    }
    seen.push(req)
    const { status = 200, body } = handler(req)
    return { status, headers: {}, body, bytes: 0, durationMs: 1 }
  }
  return { seen, transport }
}

function config(raw: Record<string, unknown>): RestConfig {
  const parsed = parseRestConfig({ baseUrl: 'https://api.example.com', ...raw })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  return parsed.value
}

const resource = (extra: Record<string, unknown> = {}) => ({
  key: 'orders',
  entityType: 'order',
  path: '/orders',
  idPath: 'id',
  ...extra,
})

const NOW = new Date('2026-10-01T12:00:00Z')

describe('authentication strategies', () => {
  it('builds a non-Bearer Authorization header from a template', async () => {
    const cfg = config({
      auth: {
        kind: 'header_template',
        headerName: 'Authorization',
        template: 'Bearer {{secret:token}}, User {{secret:apiKey}}',
      },
      resources: [resource()],
    })
    expect(secretFieldsFor(cfg.auth)).toEqual(['token', 'apiKey'])
    const { seen, transport } = fakeTransport(() => ({ body: [] }))
    await createRestClient({ config: cfg, transport }).fetchPage(
      cfg.resources[0]!,
      { token: 'p', apiKey: 'u' },
      null,
    )
    expect(seen[0]!.headers['Authorization']).toBe('Bearer p, User u')
  })

  it('places an API key in the query string and a secret path segment, never in config', async () => {
    const q = config({
      auth: { kind: 'query_param', paramName: 'clientApiId' },
      resources: [resource()],
    })
    const p = config({
      auth: { kind: 'path_secret' },
      resources: [resource({ path: '/crm.deal.list.json' })],
    })
    const a = fakeTransport(() => ({ body: [] }))
    await createRestClient({ config: q, transport: a.transport }).fetchPage(
      q.resources[0]!,
      { apiKey: 'k1' },
      null,
    )
    expect(a.seen[0]!.url.searchParams.get('clientApiId')).toBe('k1')
    const b = fakeTransport(() => ({ body: [] }))
    await createRestClient({ config: p, transport: b.transport }).fetchPage(
      p.resources[0]!,
      { token: '1/abc' },
      null,
    )
    expect(b.seen[0]!.url.pathname).toBe('/1/abc/crm.deal.list.json')
    expect(JSON.stringify(p)).not.toContain('abc')
    expect(parseRestSecrets(p.auth, { token: '../admin' }).ok).toBe(false)
    expect(parseRestSecrets(p.auth, { token: 'a/b?x=1' }).ok).toBe(false)
  })

  it('substitutes body secrets only for the body_template strategy', async () => {
    const cfg = config({
      auth: { kind: 'body_template', fields: ['token'] },
      resources: [
        resource({
          method: 'POST',
          path: '/v2.0',
          responseRoot: 'result.data',
          pagination: { kind: 'offset', in: 'body' },
          body: {
            jsonrpc: '2.0',
            method: 'get.calls_report',
            params: { access_token: '{{secret:token}}', offset: '{{offset}}', limit: '{{limit}}' },
          },
        }),
      ],
    })
    const { seen, transport } = fakeTransport(() => ({ body: { result: { data: [] } } }))
    await createRestClient({ config: cfg, transport }).fetchPage(
      cfg.resources[0]!,
      { token: 's3' },
      { offset: 50 },
    )
    expect(seen[0]!.method).toBe('POST')
    expect(seen[0]!.body).toEqual({
      jsonrpc: '2.0',
      method: 'get.calls_report',
      params: { access_token: 's3', offset: 50, limit: 50 },
    })
    expect(seen[0]!.url.search).toBe('')
    const bearerWithSecretBody = parseRestConfig({
      baseUrl: 'https://api.example.com',
      auth: { kind: 'bearer' },
      resources: [resource({ method: 'POST', body: { key: '{{secret:token}}' } })],
    })
    expect(bearerWithSecretBody.ok).toBe(false)
  })

  it('exchanges secrets for a short-lived token, caches it and refreshes once on 401', async () => {
    const cfg = config({
      auth: {
        kind: 'token_exchange',
        path: '/api/1/access_token',
        body: { apiLogin: '{{secret:apiKey}}' },
        fields: ['apiKey'],
        tokenPath: 'token',
        headerName: 'Authorization',
        template: 'Bearer {{access_token}}',
        ttlSeconds: 3_000,
      },
      resources: [resource()],
    })
    let issued = 0
    let rejectNext = false
    const { seen, transport } = fakeTransport((req) => {
      if (req.url.pathname === '/api/1/access_token') return { body: { token: `t${++issued}` } }
      if (rejectNext) {
        rejectNext = false
        return { status: 401, body: null }
      }
      return { body: [{ id: 1 }] }
    })
    const client = createRestClient({ config: cfg, transport })
    await client.fetchPage(cfg.resources[0]!, { apiKey: 'login' }, null)
    await client.fetchPage(cfg.resources[0]!, { apiKey: 'login' }, null)
    expect(issued).toBe(1)
    rejectNext = true
    await client.fetchPage(cfg.resources[0]!, { apiKey: 'login' }, null)
    expect(issued).toBe(2)
    expect(seen.find((r) => r.url.pathname === '/api/1/access_token')!.body).toEqual({
      apiLogin: 'login',
    })
    expect(seen.at(-1)!.headers['Authorization']).toBe('Bearer t2')
  })

  it.each([
    [
      { kind: 'header_template', headerName: 'Authorization', template: 'OAuth static' },
      'auth.template',
    ],
    [
      { kind: 'header_template', headerName: 'Cookie', template: '{{secret:token}}' },
      'auth.headerName',
    ],
    [{ kind: 'header_template', headerName: 'X', template: '{{secret:other}}' }, 'auth.template'],
    [{ kind: 'api_key_header', headerName: 'Authorization' }, 'auth.headerName'],
    [{ kind: 'query_param', paramName: 'a b' }, 'auth.paramName'],
    [{ kind: 'body_template', fields: ['token'] }, 'auth.fields'],
    [
      {
        kind: 'token_exchange',
        path: '//evil.example/token',
        body: { k: '{{secret:apiKey}}' },
        fields: ['apiKey'],
        tokenPath: 'token',
        headerName: 'Authorization',
        template: 'Bearer {{access_token}}',
      },
      'auth.path',
    ],
  ])('rejects unsafe auth %j', (auth, field) => {
    const parsed = parseRestConfig({
      baseUrl: 'https://api.example.com',
      auth,
      resources: [resource()],
    })
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.errors[field]).toBeDefined()
  })
})

describe('request templates and paging', () => {
  it('renders typed placeholders and omits an absent cursor', () => {
    expect(
      renderTemplate(
        { a: '{{offset}}', b: 'x-{{offset}}', c: '{{cursor}}', d: ['{{cursor}}'] },
        { offset: 5 },
      ),
    ).toEqual({
      a: 5,
      b: 'x-5',
      d: [],
    })
  })

  it('rejects unknown placeholders and oversized bodies', () => {
    const bad = (body: unknown) =>
      parseRestConfig({
        baseUrl: 'https://api.example.com',
        auth: { kind: 'bearer' },
        resources: [resource({ method: 'POST', body })],
      }).ok
    expect(bad({ a: '{{eval}}' })).toBe(false)
    expect(bad({ a: 'x'.repeat(5_000) })).toBe(false)
    expect(bad({ __proto__x: 1, ok: '{{page}}' })).toBe(true)
    expect(
      parseRestConfig({
        baseUrl: 'https://api.example.com',
        auth: { kind: 'bearer' },
        resources: [resource({ body: { a: 1 } })],
      }).ok,
    ).toBe(false)
  })

  it('follows a cursor taken from the last record and stops on hasMore=false', async () => {
    const cfg = config({
      auth: { kind: 'bearer' },
      resources: [
        resource({
          pageSize: 2,
          pagination: {
            kind: 'cursor',
            cursorParam: 'starting_after',
            nextCursorFromRecord: 'id',
            hasMorePath: 'has_more',
            sizeParam: 'limit',
          },
        }),
      ],
    })
    const pages: Record<string, unknown> = {
      '': { data: [{ id: 'a' }, { id: 'b' }], has_more: true },
      b: { data: [{ id: 'c' }], has_more: false },
    }
    const { seen, transport } = fakeTransport((req) => ({
      body: pages[req.url.searchParams.get('starting_after') ?? ''],
    }))
    const client = createRestClient({
      config: { ...cfg, resources: [{ ...cfg.resources[0]!, responseRoot: 'data' }] },
      transport,
    })
    const r = { ...cfg.resources[0]!, responseRoot: 'data' }
    const first = await client.fetchPage(r, { token: 't' }, null)
    expect(first.next).toEqual({ cursor: 'b' })
    const second = await client.fetchPage(r, { token: 't' }, first.next)
    expect(second.next).toBeNull()
    expect(seen.map((s) => s.url.searchParams.get('starting_after'))).toEqual([null, 'b'])
  })

  it('uses a first cursor, offsets from 1, filters records and treats 204 as an empty page', async () => {
    const cfg = config({
      auth: { kind: 'bearer' },
      resources: [
        resource({
          key: 'a',
          pagination: {
            kind: 'cursor',
            cursorParam: 'next',
            nextCursorPath: 'next',
            firstCursor: '0',
          },
        }),
        resource({
          key: 'b',
          pageSize: 2,
          pagination: {
            kind: 'offset',
            offsetParam: 'offset',
            limitParam: 'limit',
            firstOffset: 1,
          },
        }),
        resource({ key: 'c', recordFilter: { path: 'type', values: ['Credit'] } }),
      ],
    })
    const { seen, transport } = fakeTransport((req) =>
      req.url.searchParams.get('next') === '0'
        ? { status: 204, body: null }
        : {
            body: [
              { id: 1, type: 'Credit' },
              { id: 2, type: 'Debit' },
            ],
          },
    )
    const client = createRestClient({ config: cfg, transport })
    const [a, b, c] = cfg.resources as [
      RestConfig['resources'][0],
      RestConfig['resources'][0],
      RestConfig['resources'][0],
    ]
    expect((await client.fetchPage(a, { token: 't' }, null)).records).toEqual([])
    const page = await client.fetchPage(b, { token: 't' }, null)
    expect(seen[1]!.url.searchParams.get('offset')).toBe('1')
    expect(page.next).toEqual({ offset: 3 })
    expect((await client.fetchPage(c, { token: 't' }, null)).records).toEqual([
      { id: 1, type: 'Credit' },
    ])
  })

  it('renders the sync window in the provider format and clamps it to the maximum look-back', async () => {
    const cfg = config({
      auth: { kind: 'bearer' },
      timezone: '+03:00',
      resources: [
        resource({
          query: { dateTo: '{{now}}' },
          updatedSinceParam: 'dateFrom',
          dateFormat: 'dmy',
          maxLookbackDays: 30,
        }),
      ],
    })
    const { seen, transport } = fakeTransport(() => ({ body: [] }))
    await createRestClient({ config: cfg, transport }).fetchPage(
      cfg.resources[0]!,
      { token: 't' },
      null,
      '2026-01-01T00:00:00Z',
      NOW,
    )
    expect(seen[0]!.url.searchParams.get('dateFrom')).toBe('01/09/2026')
    expect(seen[0]!.url.searchParams.get('dateTo')).toBe('01/10/2026')
    expect(formatInstant('2026-10-01T21:30:00Z', 'ymd_hms', '+03:00')).toBe('2026-10-02 00:30:00')
    expect(formatInstant('2026-10-01T00:00:00Z', 'unix')).toBe('1790812800')
  })
})

describe('timestamps', () => {
  it('reads wall-clock values at the configured offset, never at the server time zone', () => {
    expect(parseTimestamp('2024-01-15 10:00:00', { timezone: '+03:00' })).toBe(
      '2024-01-15T07:00:00.000Z',
    )
    expect(parseTimestamp('2024-01-15 10:00:00')).toBe('2024-01-15T10:00:00.000Z')
    expect(parseTimestamp('2024-01-15 10:00:00.123', { timezone: '+03:00' })).toBe(
      '2024-01-15T07:00:00.123Z',
    )
    expect(parseTimestamp('2019-01-16T20:35:11+0900')).toBe('2019-01-16T11:35:11.000Z')
    expect(parseTimestamp('Tue, 20 Nov 2012 00:00:00 +0000')).toBe('2012-11-20T00:00:00.000Z')
    expect(parseTimestamp('14/05/2016 12:00:00', { format: 'dmy', timezone: '+03:00' })).toBe(
      '2016-05-14T09:00:00.000Z',
    )
    expect(parseTimestamp('14.05.2016', { format: 'dmy' })).toBe('2016-05-14T00:00:00.000Z')
    expect(parseTimestamp('not a date')).toBeNull()
  })

  it('normalizes Cyrillic field paths and amounts through the connector', async () => {
    const cfg = config({
      auth: { kind: 'basic' },
      timezone: '+03:00',
      resources: [
        resource({
          path: '/odata/standard.odata/Document_%D0%97%D0%B0%D0%BA%D0%B0%D0%B7',
          responseRoot: 'value',
          idPath: 'Ref_Key',
          createdAtPath: 'Date',
        }),
      ],
    })
    const { transport } = fakeTransport(() => ({
      body: { value: [{ Ref_Key: 'g1', Date: '2026-09-30T10:00:00', СуммаДокумента: '1500.50' }] },
    }))
    const connector = createRestConnector({ config: cfg, transport })
    const batch = await connector.runIncrementalSync(
      {
        credentials: { username: 'u', password: 'p' },
        historyFrom: '2026-07-01T00:00:00Z',
        now: () => NOW,
        mapping: {
          id: 'm',
          workspaceId: 'w',
          connectionId: 'c',
          version: 1,
          createdAt: '',
          createdBy: '',
          statusMaps: {},
          requiredFields: [],
          fieldMaps: {
            orders: {
              amount: { path: 'СуммаДокумента', unit: 'major' },
              currency: { fixed: 'RUB' },
            },
          },
        },
      } as unknown as Parameters<typeof connector.runIncrementalSync>[0],
      null,
    )
    expect(batch.events[0]!.occurredAt).toBe('2026-09-30T07:00:00.000Z')
    expect(batch.events[0]!.payload['amount_minor']).toBe(150_050)
  })
})

describe('compressed responses', () => {
  let server: ReturnType<typeof createServer>
  let port = 0
  beforeAll(async () => {
    server = createServer((req, res) => {
      const big = req.url === '/bomb'
      const payload = big
        ? Buffer.alloc(6 * 1024 * 1024, 32)
        : Buffer.from(JSON.stringify([{ id: 1 }]))
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(gzipSync(payload))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const get = (path: string) =>
    safeGetJson({
      url: new URL(`http://127.0.0.1:${port}${path}`),
      headers: {},
      policy: { allowlist: [`127.0.0.1:${port}`] },
      timeoutMs: 5_000,
    })

  it('decodes gzip and bounds the decoded size', async () => {
    expect((await get('/ok')).body).toEqual([{ id: 1 }])
    await expect(get('/bomb')).rejects.toMatchObject({ failure: 'TOO_LARGE' })
  })
})

describe('oauth2 authentication', () => {
  const CLIENTS = {
    portal: {
      clientId: 'cid',
      clientSecret: 'csecret',
      redirectUri: 'https://aera.example/cb',
      tokenUrl: 'https://oauth.example/token/',
      tokenRequest: 'query' as const,
    },
  }
  const oauthConfig = () =>
    config({
      auth: { kind: 'oauth2', client: 'portal', paramName: 'auth' },
      resources: [resource()],
    })
  const vault = (accessToken: string, expiresAt: string) => {
    let stored: Record<string, string> = { accessToken, refreshToken: 'r1', expiresAt }
    return {
      store: {
        load: async () => stored,
        save: async (c: Readonly<Record<string, string>>) => {
          stored = { ...c }
        },
      },
      get: () => stored,
    }
  }
  const tokenServer = () =>
    fakeTransport((req) => {
      if (req.url.host === 'oauth.example') {
        const valid = req.url.searchParams.get('refresh_token') === 'r1'
        return valid
          ? { body: { access_token: 'a2', refresh_token: 'r2', expires_in: 3600 } }
          : { status: 400, body: { error: 'invalid_grant' } }
      }
      return req.url.searchParams.get('auth') === 'a2'
        ? { body: [{ id: 1 }] }
        : { status: 401, body: null }
    })

  it('needs no typed secret and sends the token in the configured query parameter', async () => {
    const cfg = oauthConfig()
    expect(secretFieldsFor(cfg.auth)).toEqual([])
    const { seen, transport } = tokenServer()
    const future = new Date(Date.now() + 3_600_000).toISOString()
    await createRestClient({ config: cfg, transport }).fetchPage(
      cfg.resources[0]!,
      { accessToken: 'a2', refreshToken: 'r', expiresAt: future },
      null,
    )
    expect(seen[0]!.url.searchParams.get('auth')).toBe('a2')
    expect(seen[0]!.headers['authorization']).toBeUndefined()
  })

  it('refreshes an expired token once, persists the rotated pair, then uses it', async () => {
    const cfg = oauthConfig()
    const { seen, transport } = tokenServer()
    const v = vault('a1', new Date(Date.now() - 1_000).toISOString())
    const client = createRestClient({ config: cfg, transport, oauthClients: CLIENTS })
    const ctx = { key: 'ws:c1', store: v.store }
    // Two concurrent pages: one refresh request, and both use the new token.
    await Promise.all([
      client.fetchPage(cfg.resources[0]!, v.get(), null, undefined, undefined, ctx),
      client.fetchPage(cfg.resources[0]!, v.get(), null, undefined, undefined, ctx),
    ])
    const refreshes = seen.filter((r) => r.url.host === 'oauth.example')
    expect(refreshes).toHaveLength(1)
    expect(refreshes[0]!.url.searchParams.get('client_secret')).toBe('csecret')
    expect(v.get()).toMatchObject({ accessToken: 'a2', refreshToken: 'r2' })
    const pages = seen.filter((r) => r.url.host !== 'oauth.example')
    expect(pages.map((r) => r.url.searchParams.get('auth'))).toEqual(['a2', 'a2'])
  })

  it('reports a refused refresh as revoked and never refreshes without a store', async () => {
    const cfg = oauthConfig()
    const { transport } = fakeTransport(() => ({ status: 400, body: { error: 'invalid_grant' } }))
    const v = vault('a1', new Date(Date.now() - 1_000).toISOString())
    const client = createRestClient({ config: cfg, transport, oauthClients: CLIENTS })
    await expect(
      client.fetchPage(cfg.resources[0]!, v.get(), null, undefined, undefined, {
        key: 'ws:c2',
        store: v.store,
      }),
    ).rejects.toMatchObject({ code: 'AUTH_REVOKED' })
    await expect(
      client.fetchPage(cfg.resources[0]!, v.get(), null, undefined, undefined, { key: 'ws:c3' }),
    ).rejects.toMatchObject({ code: 'AUTH_EXPIRED' })
  })

  it('refreshes once after a 401 for a token that looked valid', async () => {
    const cfg = oauthConfig()
    const { seen, transport } = tokenServer()
    const v = vault('a1', new Date(Date.now() + 3_600_000).toISOString())
    const client = createRestClient({ config: cfg, transport, oauthClients: CLIENTS })
    const page = await client.fetchPage(cfg.resources[0]!, v.get(), null, undefined, undefined, {
      key: 'ws:c4',
      store: v.store,
    })
    expect(page.records).toHaveLength(1)
    expect(seen.map((r) => r.url.host)).toEqual([
      'api.example.com',
      'oauth.example',
      'api.example.com',
    ])
    expect(v.get()['refreshToken']).toBe('r2')
  })
})
