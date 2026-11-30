import { startRestFixture, type RestFixture } from '@aera/connector-testkit/rest-fixture'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseRestConfig, parseRestSecrets, resourceUrl } from './config'
import type { RestTransport } from './connector'
import {
  createRestClient,
  createRestConnector,
  httpStatusError,
  restCapabilities,
  yandexDirectHttpError,
} from './connector'
import { diffMappings, requiredFieldsFor, validateMapping } from './mapping'
import { parseFieldMaps, parseStatusMaps } from './mapping-input'
import { currencyExponent, toMinorUnits } from './money'
import { discoverFields, parsePath, readPath } from './paths'
import { DraftError, fetchRestSample, testRestConnection, validateRestDraft } from './probe'

const resource = (overrides: Record<string, unknown> = {}) => ({
  key: 'orders',
  entityType: 'order',
  path: '/orders',
  idPath: 'id',
  ...overrides,
})

describe('Yandex Direct safe provider failure classifications', () => {
  const from = (body: unknown, status = 400) =>
    yandexDirectHttpError({ body, status, headers: {}, bytes: 0, durationMs: 1 })

  it('distinguishes developer API approval from ordinary invalid parameters, no raw messages', () => {
    const error = from(
      JSON.stringify({
        error: { error_code: 58, error_string: 'sensitive provider message', request_id: 'x' },
      }),
    )
    expect(error.code).toBe('PROVIDER_APP_APPROVAL_REQUIRED')
    expect(error.message).not.toContain('sensitive')
    expect(from({ error: { error_code: 8000 } }).code).toBe('VALIDATION_FAILED')
  })
  it('distinguishes OAuth grant failure and Direct account access', () => {
    expect(from({ error: { error_code: 53 } }).code).toBe('AUTH_INVALID')
    for (const code of [54, 513, 3000])
      expect(from({ error: { error_code: code } }).code).toBe('AUTH_SCOPE_MISSING')
  })
  it('never parses unbounded or malformed provider responses', () => {
    expect(from('x'.repeat(16_385)).code).toBe('VALIDATION_FAILED')
    expect(from('{bad-json').code).toBe('VALIDATION_FAILED')
    expect(from({ error: 'bad-shape' }).code).toBe('VALIDATION_FAILED')
  })
})

describe('configuration validation', () => {
  it('accepts a minimal valid configuration with bounded defaults', () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://erp.example.com/api/',
      auth: { kind: 'bearer' },
      resources: [resource()],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.baseUrl).toBe('https://erp.example.com/api')
    expect(parsed.value.resources[0]).toMatchObject({ pageSize: 50, timeoutMs: 15_000 })
    expect(resourceUrl(parsed.value, parsed.value.resources[0]!).toString()).toBe(
      'https://erp.example.com/api/orders',
    )
  })

  it.each([
    [{ baseUrl: 'ftp://x.example.com' }, 'baseUrl', 'SCHEME_NOT_ALLOWED'],
    [{ baseUrl: 'file:///etc' }, 'baseUrl', 'SCHEME_NOT_ALLOWED'],
    [{ baseUrl: 'https://u:p@x.example.com' }, 'baseUrl', 'CREDENTIALS_IN_URL'],
    [{ baseUrl: 'https://x.example.com/?token=1' }, 'baseUrl', 'QUERY_NOT_ALLOWED'],
    [{ baseUrl: 'not a url' }, 'baseUrl', 'INVALID_URL'],
    [{ auth: { kind: 'oauth1' } }, 'auth.kind', 'UNSUPPORTED'],
    [{ auth: { kind: 'oauth2' } }, 'auth.client', 'REQUIRED'],
    [{ auth: { kind: 'oauth2', client: 'x', paramName: 'a b' } }, 'auth.paramName', 'INVALID'],
    [{ auth: { kind: 'oauth2', client: 'x', scheme: 'Token' } }, 'auth.scheme', 'INVALID'],
    [
      { auth: { kind: 'api_key_header', headerName: 'Authorization' } },
      'auth.headerName',
      'HEADER_NOT_ALLOWED',
    ],
    [
      { auth: { kind: 'api_key_header', headerName: 'Cookie' } },
      'auth.headerName',
      'HEADER_NOT_ALLOWED',
    ],
    [
      { staticHeaders: { Authorization: 'Bearer x' } },
      'staticHeaders.Authorization',
      'HEADER_NOT_ALLOWED',
    ],
    [{ staticHeaders: { 'X-Api-Key': 'x' } }, 'staticHeaders.X-Api-Key', 'HEADER_NOT_ALLOWED'],
    [
      { staticHeaders: { 'X-Auth-Token': 'x' } },
      'staticHeaders.X-Auth-Token',
      'HEADER_NOT_ALLOWED',
    ],
    [
      { staticHeaders: { 'X-Client-Secret': 'x' } },
      'staticHeaders.X-Client-Secret',
      'HEADER_NOT_ALLOWED',
    ],
    [
      { staticHeaders: { 'X-Forwarded-For': '1.2.3.4' } },
      'staticHeaders.X-Forwarded-For',
      'HEADER_NOT_ALLOWED',
    ],
    [{ staticHeaders: { Host: 'internal' } }, 'staticHeaders.Host', 'HEADER_NOT_ALLOWED'],
    [
      { staticHeaders: { 'X-Tenant': 'a\r\nInjected: 1' } },
      'staticHeaders.X-Tenant',
      'INVALID_VALUE',
    ],
    [{ resources: [resource({ path: '//evil.example/x' })] }, 'resources.0.path', 'INVALID_PATH'],
    [{ resources: [resource({ path: '/a/../../admin' })] }, 'resources.0.path', 'INVALID_PATH'],
    [{ resources: [resource({ path: 'orders' })] }, 'resources.0.path', 'INVALID_PATH'],
    [{ resources: [resource({ path: '/orders?x=1' })] }, 'resources.0.path', 'INVALID_PATH'],
    [
      { resources: [resource({ entityType: 'web_session' })] },
      'resources.0.entityType',
      'UNSUPPORTED_ENTITY_TYPE',
    ],
    [{ resources: [resource({ idPath: '' })] }, 'resources.0.idPath', 'MISSING_EXTERNAL_ID'],
    [{ resources: [resource({ idPath: 'a.__proto__.b' })] }, 'resources.0.idPath', 'INVALID_PATH'],
    [{ resources: [resource({ pageSize: 5_000 })] }, 'resources.0.pageSize', 'OUT_OF_RANGE'],
    [{ resources: [resource({ timeoutMs: 120_000 })] }, 'resources.0.timeoutMs', 'OUT_OF_RANGE'],
    [{ resources: [resource(), resource()] }, 'resources.1.key', 'DUPLICATE_KEY'],
    [{ resources: [] }, 'resources', 'REQUIRED'],
  ])('rejects %j at %s', (patch, field, code) => {
    const parsed = parseRestConfig({
      baseUrl: 'https://erp.example.com',
      auth: { kind: 'bearer' },
      resources: [resource()],
      ...patch,
    })
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.errors[field]).toBe(code)
  })

  it('requires the secret that matches the auth strategy', () => {
    expect(parseRestSecrets({ kind: 'bearer' }, {}).ok).toBe(false)
    expect(parseRestSecrets({ kind: 'bearer' }, { token: 't' })).toEqual({
      ok: true,
      value: { token: 't' },
    })
    expect(parseRestSecrets({ kind: 'basic' }, { username: 'a:b', password: 'p' }).ok).toBe(false)
    expect(
      parseRestSecrets({ kind: 'api_key_header', headerName: 'X-Key' }, { apiKey: 'k' }).ok,
    ).toBe(true)
  })
})

describe('paths and money', () => {
  it('reads plain data paths only', () => {
    const doc = { a: { b: [{ c: 7 }] }, list: [1, 2] }
    expect(readPath(doc, 'a.b[0].c')).toBe(7)
    expect(readPath(doc, 'list[1]')).toBe(2)
    expect(readPath(doc, 'a.missing')).toBeUndefined()
    expect(parsePath('constructor.prototype')).toBeNull()
    expect(parsePath('a.b()')).toBeNull()
    expect(parsePath('a[*]')).toBeNull()
    expect(readPath(JSON.parse('{"__proto__":{"x":1}}'), '__proto__.x')).toBeUndefined()
  })

  it('converts amounts to integer minor units without float drift', () => {
    expect(toMinorUnits('30000', 'major', 'RUB')).toBe(3_000_000)
    expect(toMinorUnits(270.1, 'major', 'RUB')).toBe(27_010)
    expect(toMinorUnits('1 234,56', 'major', 'RUB')).toBe(123_456)
    expect(toMinorUnits(0.1 + 0.2, 'major', 'USD')).toBe(30)
    expect(toMinorUnits('500', 'major', 'JPY')).toBe(500)
    expect(toMinorUnits('1.234', 'major', 'KWD')).toBe(1_234)
    expect(toMinorUnits(2_700_000, 'minor', 'RUB')).toBe(2_700_000)
    expect(toMinorUnits('12.5', 'minor', 'RUB')).toBeUndefined()
    expect(toMinorUnits('abc', 'major', 'RUB')).toBeUndefined()
    expect(toMinorUnits({ value: 1 }, 'major', 'RUB')).toBeUndefined()
  })

  it('covers every current ISO 4217 exceptional minor-unit exponent', () => {
    const zero = [
      'BIF',
      'CLP',
      'DJF',
      'GNF',
      'ISK',
      'JPY',
      'KMF',
      'KRW',
      'PYG',
      'RWF',
      'UGX',
      'UYI',
      'VND',
      'VUV',
      'XAF',
      'XOF',
      'XPF',
    ]
    const three = ['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']
    for (const code of zero) expect(currencyExponent(code), code).toBe(0)
    for (const code of three) expect(currencyExponent(code), code).toBe(3)
    expect(currencyExponent('CLF')).toBe(4)
    expect(currencyExponent('UYW')).toBe(4)
    expect(currencyExponent('USD')).toBe(2)
    expect(currencyExponent('XAD')).toBe(2)
    expect(currencyExponent('XCG')).toBe(2)
    expect(currencyExponent('ZWG')).toBe(2)
    // Removed and made-up codes must not silently fall back to two decimals.
    expect(currencyExponent('BGN')).toBeUndefined()
    expect(currencyExponent('ZZZ')).toBeUndefined()
    expect(toMinorUnits('1', 'major', 'BGN')).toBeUndefined()
    expect(toMinorUnits('1', 'major', 'ZZZ')).toBeUndefined()
    for (const code of [
      'XAG',
      'XAU',
      'XBA',
      'XBB',
      'XBC',
      'XBD',
      'XDR',
      'XPD',
      'XPT',
      'XSU',
      'XTS',
      'XUA',
      'XXX',
    ]) {
      expect(currencyExponent(code), code).toBeUndefined()
      expect(toMinorUnits('1', 'major', code), code).toBeUndefined()
    }
    expect(toMinorUnits('1.23456', 'major', 'CLF')).toBe(12_346)
    expect(toMinorUnits('1.6', 'major', 'UYI')).toBe(2)
  })

  it('discovers scalar fields with presence and truncated examples', () => {
    const fields = discoverFields([
      { id: 1, total: { amount: '10.00' }, note: 'x'.repeat(200) },
      { id: 2, total: { amount: null } },
    ])
    expect(fields.find((f) => f.path === 'total.amount')).toMatchObject({
      type: 'string',
      presence: 0.5,
    })
    expect(fields.find((f) => f.path === 'note')?.example).toHaveLength(80)
  })
})

describe('mapping prototype safety', () => {
  it('rejects dangerous REST resource keys before constructing mapping objects', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const raw = JSON.parse(
        JSON.stringify({ __key: { label: { path: 'title' } } }).replace(
          '"__key"',
          JSON.stringify(key),
        ),
      )
      const mapped = parseFieldMaps(raw)
      expect(mapped.ok).toBe(false)
      if (!mapped.ok) expect(mapped.errors[`fieldMaps.${key}`]).toBe('INVALID_KEY')
      const config = parseRestConfig({
        baseUrl: 'https://erp.example.com',
        auth: { kind: 'bearer' },
        resources: [resource({ key })],
      })
      expect(config.ok).toBe(false)
    }
    expect(Object.prototype).not.toHaveProperty('label')
  })

  it('preserves provider native status keys without altering object prototypes', () => {
    const parsed = parseStatusMaps(
      JSON.parse('{"order":{"__proto__":"committed","constructor":"completed"}}'),
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(Object.getPrototypeOf(parsed.value.order)).toBeNull()
    expect(Object.keys(parsed.value.order ?? {}).sort()).toEqual(['__proto__', 'constructor'])
  })
})

describe('mapping validation', () => {
  const config = parseRestConfig({
    baseUrl: 'https://erp.example.com',
    auth: { kind: 'bearer' },
    resources: [
      resource({ createdAtPath: 'created' }),
      {
        key: 'payments',
        entityType: 'payment',
        path: '/payments',
        idPath: 'id',
        createdAtPath: 'paid_at',
      },
      { key: 'customers', entityType: 'customer', path: '/customers', idPath: 'id' },
    ],
  })
  if (!config.ok) throw new Error('fixture config invalid')
  const codes = (v: ReturnType<typeof validateMapping>) =>
    v.issues.map((i) => `${i.resource}.${i.field}:${i.code}`)

  it('catches missing ids, bad amounts, bad timestamps and duplicates in the sample', () => {
    const v = validateMapping(
      config.value,
      {
        orders: {
          amount: { path: 'sum', unit: 'major' },
          currency: { fixed: 'RUB' },
          status: { path: 'state' },
        },
        payments: {
          amount: { path: 'sum', unit: 'major' },
          currency: { fixed: 'RUB' },
          confirmed: { always: true },
        },
      },
      { order: { paid: 'committed' } },
      {
        orders: [
          { id: 'A', sum: '100', created: '2026-09-01', state: 'paid' },
          { id: 'A', sum: 'lots', created: 'yesterday', state: 'weird' },
          { sum: '1', created: '2026-09-02' },
        ],
        payments: [{ id: 'P', sum: '5', paid_at: '2026-09-03T10:00:00Z' }],
        customers: [{ id: 'C' }],
      },
    )
    expect(v.valid).toBe(false)
    expect(codes(v)).toEqual(
      expect.arrayContaining([
        'orders.idPath:DUPLICATE_EXTERNAL_ID',
        'orders.idPath:MISSING_EXTERNAL_ID',
        'orders.amount:INVALID_AMOUNT_TYPE',
        'orders.createdAtPath:UNPARSEABLE_TIMESTAMP',
        'order.statusMaps.weird:STATUS_UNMAPPED',
      ]),
    )
    expect(v.statuses.order).toEqual(['paid', 'weird'])
    expect(v.preview[0]).toMatchObject({ externalId: 'A', amountMinor: 10_000, state: 'committed' })
  })

  it('requires explicit payment semantics and rejects impossible status mappings', () => {
    const v = validateMapping(
      config.value,
      {
        payments: { amount: { path: 'id', unit: 'major' } },
        customers: { amount: { path: 'x', unit: 'major' }, currency: { fixed: 'RUB' } },
        orders: {
          relations: {
            outcome: { path: 'x', target: 'orders' },
            customer: { path: 'c', target: 'payments' },
          },
        },
        ghosts: {},
      },
      {
        order: { paid: 'refunded', open: 'qualified' },
        payment: { ok: 'completed' },
        lead: { a: 'created' },
      },
      { orders: [], payments: [], customers: [] },
    )
    expect(codes(v)).toEqual(
      expect.arrayContaining([
        'payments.confirmed:CONFIRMATION_RULE_REQUIRED',
        'payments.currency:CURRENCY_REQUIRED',
        'payments.amount:DUPLICATE_CRITICAL_MAPPING',
        'customers.amount:FIELD_NOT_ALLOWED_FOR_TYPE',
        'orders.relations.outcome:FIELD_NOT_ALLOWED_FOR_TYPE',
        'orders.relations.customer:UNKNOWN_RELATION_TARGET',
        'ghosts.resource:UNKNOWN_RESOURCE',
        'payment.statusMaps.ok:UNSUPPORTED_STATUS_TRANSITION',
        'lead.statusMaps:UNSUPPORTED_ENTITY_TYPE',
      ]),
    )
    expect(codes(v)).not.toContain('order.statusMaps.paid:UNSUPPORTED_STATUS_TRANSITION')
  })

  it('derives capabilities and drift rules from what is actually mapped', () => {
    const maps = {
      orders: { amount: { path: 'sum', unit: 'major' as const }, currency: { fixed: 'RUB' } },
      payments: {
        amount: { path: 'sum', unit: 'major' as const },
        currency: { path: 'cur' },
        confirmed: { path: 'state', values: ['paid'] },
      },
    }
    const caps = restCapabilities(config.value, maps)
    expect(caps).toMatchObject({
      orders: true,
      payments: true,
      customers: true,
      expectedValue: true,
      verifiedRevenue: true,
      polling: true,
    })
    expect(restCapabilities(config.value, {}).verifiedRevenue).toBe(false)
    expect(requiredFieldsFor(config.value, maps)).toEqual([
      { providerEntityType: 'orders', canonicalType: 'order', fields: ['amount_minor'] },
      {
        providerEntityType: 'payments',
        canonicalType: 'payment',
        fields: ['amount_minor', 'currency'],
      },
    ])
  })

  it('parses untrusted mapping input strictly', () => {
    expect(parseFieldMaps({ orders: { amount: { path: 'x', unit: 'cents' } } }).ok).toBe(false)
    expect(parseFieldMaps({ orders: { script: 'return 1' } }).ok).toBe(false)
    expect(parseFieldMaps({ orders: { confirmed: { path: 'state' } } }).ok).toBe(false)
    expect(parseStatusMaps({ order: { paid: 'teleported' } }).ok).toBe(false)
    expect(parseStatusMaps({ order: { paid: 'completed' } })).toEqual({
      ok: true,
      value: { order: { paid: 'completed' } },
    })
  })

  it('diffs mapping versions rule by rule', () => {
    const changes = diffMappings(
      {
        fieldMaps: { orders: { amount: { path: 'sum', unit: 'major' } } },
        statusMaps: { order: { paid: 'committed' } },
      },
      {
        fieldMaps: { orders: { amount: { path: 'sum', unit: 'minor' } } },
        statusMaps: { order: { paid: 'completed', new: 'created' } },
      },
    )
    expect(changes.map((c) => `${c.scope}:${c.resourceOrType}.${c.field}`)).toEqual([
      'field:orders.amount',
      'status:order.paid',
      'status:order.new',
    ])
  })
})

describe('wizard probes and sync against a real HTTP API', () => {
  let fixture: RestFixture
  let policy: { allowlist: string[] }
  const connection = () => ({ baseUrl: `${fixture.url}/v1`, auth: { kind: 'bearer' } })
  const recent = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()

  beforeAll(async () => {
    fixture = await startRestFixture({
      auth: { kind: 'bearer', token: 'live-token' },
      resources: {
        '/v1/orders': {
          pagination: 'offset',
          root: 'result.items',
          records: Array.from({ length: 7 }, (_, i) => ({
            id: 1000 + i,
            state: i === 0 ? 'confirmed' : 'draft',
            money: { value: '30000.00', code: 'RUB' },
            created: recent(i + 1),
          })),
        },
        '/v1/old': {
          pagination: 'none',
          root: '',
          records: [
            { id: 'recent', created: recent(3) },
            { id: 'ancient', created: recent(400) },
            { name: 'no id' },
          ],
        },
      },
    })
    policy = { allowlist: [`127.0.0.1:${fixture.port}`] }
  })

  afterAll(async () => {
    await fixture.close()
  })

  it('tests the connection and reports rejected credentials without echoing them', async () => {
    const ok = await testRestConnection(
      { connection: connection(), secrets: { token: 'live-token' }, path: '/orders' },
      { policy },
    )
    expect(ok).toMatchObject({ reachable: true, authAccepted: true, code: 'OK' })
    const bad = await testRestConnection(
      { connection: connection(), secrets: { token: 'guess' }, path: '/orders' },
      { policy },
    )
    expect(bad).toMatchObject({ reachable: true, authAccepted: false, code: 'AUTH_INVALID' })
    expect(JSON.stringify(bad)).not.toContain('guess')
    const blocked = await testRestConnection(
      { connection: connection(), secrets: { token: 'live-token' } },
      { policy: { allowlist: [] } },
    )
    expect(blocked).toMatchObject({ reachable: false, code: 'EGRESS_BLOCKED:SCHEME_NOT_ALLOWED' })
    const lastHeaders = fixture.requests.at(-1)!.headers
    expect(lastHeaders.cookie).toBeUndefined()
  })

  it('fetches a bounded sample and suggests the record array when the root is wrong', async () => {
    const wrongRoot = await fetchRestSample(
      {
        connection: connection(),
        resource: resource({ responseRoot: 'items' }),
        secrets: { token: 'live-token' },
      },
      { policy },
    )
    expect(wrongRoot.records).toEqual([])
    expect(wrongRoot.rootCandidates).toContain('result.items')
    const sample = await fetchRestSample(
      {
        connection: connection(),
        resource: resource({
          responseRoot: 'result.items',
          pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
          pageSize: 5,
        }),
        secrets: { token: 'live-token' },
      },
      { policy },
    )
    expect(sample.records).toHaveLength(5)
    expect(sample.hasMore).toBe(true)
    expect(sample.fields.map((f) => f.path)).toEqual(
      expect.arrayContaining(['id', 'money.value', 'money.code', 'state']),
    )
  })

  it('reports the normalized ConnectorError before the REST DraftError', async () => {
    const original = new TypeError('provider raw value and bearer token are not public')
    const observed: Array<{ error: unknown; resource: string }> = []
    const input = {
      connection: { baseUrl: 'https://erp.example.com/api', auth: { kind: 'bearer' } },
      resources: [resource()],
      secrets: { token: 'never-expose-test-only' },
      fieldMaps: {},
      statusMaps: {},
    }
    const options = {
      policy: { allowlist: [] },
      transport: async () => {
        throw original
      },
      onValidationProbeError: (error: unknown, resourceKey: string) => {
        observed.push({ error, resource: resourceKey })
      },
    }
    await expect(validateRestDraft(input, options)).rejects.toMatchObject({
      name: 'DraftError',
      errors: { 'resources.orders': 'PROVIDER_UNAVAILABLE' },
    })
    expect(observed).toHaveLength(1)
    expect(observed[0]?.resource).toBe('orders')
    expect(observed[0]?.error).toMatchObject({
      name: 'ConnectorError',
      code: 'PROVIDER_UNAVAILABLE',
    })

    // Monitoring must not introduce new failure modes into otherwise identical activation.
    await expect(
      validateRestDraft(input, {
        ...options,
        onValidationProbeError: () => {
          throw new Error('observer is unavailable')
        },
      }),
    ).rejects.toMatchObject({
      name: 'DraftError',
      errors: { 'resources.orders': 'PROVIDER_UNAVAILABLE' },
    })
  })

  it('connects when a secondary skippable list is refused as a request; never the first one', async () => {
    const refusing = (refused: string) => ({
      policy: { allowlist: [] },
      transport: async ({ url }: { url: URL }) => ({
        status: url.pathname.endsWith(refused) ? 412 : 200,
        headers: {},
        body: url.pathname.endsWith(refused) ? { errors: [{ code: 3005 }] } : [],
        bytes: 2,
        durationMs: 1,
      }),
    })
    const input = {
      connection: { baseUrl: 'https://erp.example.com/api', auth: { kind: 'bearer' } },
      resources: [
        resource({ onDenied: 'skip' }),
        resource({
          key: 'products',
          entityType: 'product_or_service',
          path: '/products',
          onDenied: 'skip',
        }),
      ],
      secrets: { token: 't' },
      fieldMaps: {},
      statusMaps: {},
    }
    await expect(validateRestDraft(input, refusing('/products'))).resolves.toMatchObject({
      config: expect.anything(),
    })
    await expect(validateRestDraft(input, refusing('/orders'))).rejects.toMatchObject({
      name: 'DraftError',
      errors: { 'resources.orders': 'VALIDATION_FAILED' },
    })
  })

  it('keeps the provider error number, never its text', () => {
    const error = httpStatusError({
      status: 412,
      headers: {},
      body: { errors: [{ code: 3005, error: 'secret echo' }] },
      bytes: 1,
      durationMs: 1,
    })
    expect(error.message).toContain('provider error 3005')
    expect(error.message).not.toContain('secret')
  })

  it('validates a draft against a fresh server-side sample', async () => {
    const result = await validateRestDraft(
      {
        connection: connection(),
        resources: [resource({ responseRoot: 'result.items', createdAtPath: 'created' })],
        secrets: { token: 'live-token' },
        fieldMaps: {
          orders: {
            amount: { path: 'money.value', unit: 'major' },
            currency: { path: 'money.code' },
            status: { path: 'state' },
          },
        },
        statusMaps: { order: { confirmed: 'committed', draft: 'created' } },
      },
      { policy },
    )
    expect(result.valid).toBe(true)
    expect(result.capabilities.expectedValue).toBe(true)
    expect(result.preview[0]).toMatchObject({
      externalId: '1000',
      amountMinor: 3_000_000,
      currency: 'RUB',
      state: 'committed',
    })
    await expect(
      validateRestDraft(
        {
          connection: connection(),
          resources: [resource()],
          secrets: {},
          fieldMaps: {},
          statusMaps: {},
        },
        { policy },
      ),
    ).rejects.toBeInstanceOf(DraftError)
  })

  it('syncs within the history window, skips records without an id, and resumes after a rate limit', async () => {
    const parsed = parseRestConfig({
      ...connection(),
      resources: [
        {
          key: 'old',
          entityType: 'customer',
          path: '/old',
          idPath: 'id',
          createdAtPath: 'created',
        },
        resource({
          responseRoot: 'result.items',
          pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
          pageSize: 3,
        }),
      ],
    })
    if (!parsed.ok) throw new Error('config')
    const connector = createRestConnector({ config: parsed.value, policy })
    const ctx = {
      workspaceId: 'ws',
      connectionId: 'c',
      credentials: { token: 'live-token' },
      config: {},
      historyFrom: recent(90),
      now: () => new Date(),
      logger: { info() {}, warn() {}, error() {} },
    }
    const first = await connector.runIncrementalSync(ctx, null)
    expect(first.events.map((e) => e.providerEntityId)).toEqual(['recent'])
    expect(first.warnings).toContain('RECORD_WITHOUT_EXTERNAL_ID')
    expect(first.hasMore).toBe(true)
    fixture.injectRateLimit(11)
    const limited = await connector
      .runIncrementalSync(ctx, first.nextCursor)
      .catch((e: unknown) => e)
    expect(limited).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 11, retryable: true })
    const ids: string[] = []
    let cursor = first.nextCursor
    for (let i = 0; i < 10; i += 1) {
      const batch = await connector.runIncrementalSync(ctx, cursor)
      ids.push(...batch.events.map((e) => e.providerEntityId))
      cursor = batch.nextCursor
      if (!batch.hasMore) break
    }
    expect(ids).toEqual(['1000', '1001', '1002', '1003', '1004', '1005', '1006'])
    const events = (await connector.runIncrementalSync(ctx, null)).events
    expect(events[0]?.payload).toEqual({ created_at: expect.any(String) })
  })
})

describe('token exchange: distinguish invalid credentials from broken provider API', () => {
  const login = (authStatus: number, tokenBody: unknown = null) => {
    const parsed = parseRestConfig({
      baseUrl: 'https://app3.sqns.ru/api/v2',
      auth: {
        kind: 'token_exchange',
        path: '/auth',
        body: { email: '{{secret:username}}', password: '{{secret:password}}' },
        fields: ['username', 'password'],
        tokenPath: 'token',
        headerName: 'Authorization',
        template: 'Bearer {{access_token}}',
        ttlSeconds: 3000,
      },
      resources: [
        {
          key: 'visits',
          entityType: 'booking',
          path: '/visit',
          idPath: 'id',
          responseRoot: 'data',
        },
      ],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error('Fixture REST config invalid')
    const calls: Array<{ pathname: string; method?: string; body?: string }> = []
    const transport: RestTransport = async (request) => {
      calls.push({ pathname: request.url.pathname, method: request.method, body: request.body })
      return {
        status: request.url.pathname === '/api/v2/auth' ? authStatus : 200,
        headers: {},
        body: request.url.pathname === '/api/v2/auth' ? tokenBody : { data: [] },
        bytes: 0,
        durationMs: 1,
      }
    }
    const client = createRestClient({ config: parsed.value, transport })
    const fetch = () =>
      client.fetchPage(
        parsed.value.resources[0]!,
        { username: 'operator@example.test', password: 'fixture-secret' },
        null,
      )
    return { fetch, calls }
  }

  it.each([
    [400, 'VALIDATION_FAILED'],
    [401, 'AUTH_INVALID'],
    [403, 'AUTH_SCOPE_MISSING'],
    [404, 'PROVIDER_SCHEMA_CHANGED'],
    [405, 'PROVIDER_SCHEMA_CHANGED'],
    [422, 'VALIDATION_FAILED'],
  ] as const)(
    'maps login HTTP %i to %s instead of blaming every response on credentials',
    async (status, code) => {
      const { fetch, calls } = login(status)
      await expect(fetch()).rejects.toMatchObject({ code })
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ pathname: '/api/v2/auth', method: 'POST' })
      expect(JSON.stringify(calls[0])).toContain('operator@example.test')
    },
  )

  it('distinguishes a mismatched token response from a bad password', async () => {
    const { fetch, calls } = login(200, { data: { access_token: 'token-in-another-path' } })
    await expect(fetch()).rejects.toMatchObject({ code: 'PROVIDER_SCHEMA_CHANGED' })
    expect(calls).toHaveLength(1)
  })

  it('uses the configured token path and calls a read-only endpoint after successful login', async () => {
    const { fetch, calls } = login(200, { token: 'test-token' })
    await expect(fetch()).resolves.toBeDefined()
    expect(calls.map(({ pathname }) => pathname)).toEqual(['/api/v2/auth', '/api/v2/visit'])
  })
})
