import type { ConnectorContext, RawConnectorEvent } from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { startRestFixture, type RestFixture } from '@aera/connector-testkit/rest-fixture'
import type { MappingProfile } from '@aera/domain'
import { afterAll, describe, expect, it } from 'vitest'
import { parseRestConfig, type RestConfig } from './config'
import { createRestConnector, restCapabilities } from './connector'
import { extractRecord } from './extract'

const now = new Date('2026-09-24T10:00:00.000Z')
const fixtures: RestFixture[] = []

afterAll(async () => {
  await Promise.all(fixtures.map((f) => f.close()))
})

const iso = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString()

function orders(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `ORD-${String(i + 1).padStart(3, '0')}`,
    status: i % 3 === 0 ? 'paid' : 'new',
    total: `${1000 + i}.50`,
    currency: 'RUB',
    customer_id: `C-${(i % 4) + 1}`,
    created_at: iso(10_000 - i),
    updated_at: iso(1_000 - i),
  }))
}

const fieldMaps: MappingProfile['fieldMaps'] = {
  orders: {
    amount: { path: 'total', unit: 'major' },
    currency: { path: 'currency' },
    status: { path: 'status' },
    relations: { customer: { path: 'customer_id', target: 'customers' } },
  },
  customers: { label: { path: 'name' } },
}

const mapping: MappingProfile = {
  id: 'm1',
  workspaceId: 'ws',
  connectionId: 'conn',
  version: 1,
  createdAt: now.toISOString(),
  createdBy: 'owner',
  statusMaps: { order: { paid: 'committed', new: 'created' } },
  requiredFields: [],
  fieldMaps,
}

describeConnectorContract('universal REST', async () => {
  const fixture = await startRestFixture({
    auth: { kind: 'bearer', token: 'valid-token' },
    resources: {
      '/api/orders': { records: [], pagination: 'page', root: 'data' },
      '/api/customers': { records: [], pagination: 'cursor', root: 'items' },
    },
  })
  fixtures.push(fixture)
  const parsed = parseRestConfig({
    baseUrl: `${fixture.url}/api`,
    auth: { kind: 'bearer' },
    resources: [
      {
        key: 'orders',
        entityType: 'order',
        path: '/orders',
        responseRoot: 'data',
        pagination: { kind: 'page', pageParam: 'page', sizeParam: 'per_page', firstPage: 1 },
        pageSize: 10,
        idPath: 'id',
        createdAtPath: 'created_at',
        updatedAtPath: 'updated_at',
      },
      {
        key: 'customers',
        entityType: 'customer',
        path: '/customers',
        responseRoot: 'items',
        pagination: {
          kind: 'cursor',
          cursorParam: 'cursor',
          nextCursorPath: 'next_cursor',
          sizeParam: 'limit',
        },
        pageSize: 10,
        idPath: 'id',
        updatedAtPath: 'updated_at',
      },
    ],
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  const config: RestConfig = parsed.value
  const connector = createRestConnector({
    config,
    capabilities: restCapabilities(config, fieldMaps),
    policy: { allowlist: [`127.0.0.1:${fixture.port}`] },
  })
  const context = (token: string): ConnectorContext => ({
    workspaceId: 'ws',
    connectionId: 'conn',
    credentials: { token },
    config: config as unknown as Record<string, unknown>,
    mapping,
    historyFrom: new Date(now.getTime() - 90 * 86_400_000).toISOString(),
    now: () => now,
    logger: { info() {}, warn() {}, error() {} },
  })
  let version = 0
  const touch = () => {
    version += 1
    const record = { ...orders(25)[4]!, status: `S${version}`, updated_at: iso(-version) }
    fixture.upsert('/api/orders', record)
    return record.id
  }
  const sample = (payload: Record<string, unknown>, type = 'orders'): RawConnectorEvent => ({
    providerEntityType: type,
    providerEntityId: 'X-1',
    eventType: 'snapshot',
    occurredAt: now.toISOString(),
    payload,
  })
  return {
    connector,
    contexts: {
      valid: context('valid-token'),
      invalid: context('wrong-token'),
      expired: context('expired-token'),
      revoked: context('revoked-token'),
    },
    seed: async () => {
      for (const record of orders(25)) fixture.upsert('/api/orders', record)
      for (let i = 1; i <= 12; i += 1)
        fixture.upsert('/api/customers', {
          id: `C-${i}`,
          name: `Client ${i}`,
          updated_at: iso(2_000 + i),
        })
    },
    mutate: async () => touch(),
    mutateSilently: async () => touch(),
    deleteOne: async () => 'ORD-001',
    injectRateLimit: () => fixture.injectRateLimit(9),
    injectTransientFailure: () => fixture.injectOutage(),
    samples: {
      unknownState: sample({ status: 'CUSTOM_42', amount_minor: 100, currency: 'RUB' }),
      missingOptional: sample({ status: 'new' }),
      withMoney: sample({ amount_minor: 27_000_00, currency: 'RUB', status: 'paid' }),
    },
  }
})

describe('provider stage identity', () => {
  it('keeps the Bitrix pipeline prefix in the native status payload', () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://example.invalid/rest',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'deals',
          entityType: 'opportunity',
          path: '/deals',
          pagination: { kind: 'offset', offsetParam: 'start' },
          pageSize: 50,
          idPath: 'ID',
        },
      ],
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const record = extractRecord(
      { ID: '42', STAGE_ID: 'C12:WON' },
      parsed.value.resources[0]!,
      { status: { path: 'STAGE_ID' } },
    )
    expect(record.payload['status']).toBe('C12:WON')
  })
})
