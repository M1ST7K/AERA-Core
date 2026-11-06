import type { ConnectorContext } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { parseRestConfig } from './config'
import { createRestConnector, type RestTransport } from './connector'

const NOW = new Date('2026-11-06T09:00:00Z')

function context(config: object): ConnectorContext {
  return {
    workspaceId: 'ws_sync',
    connectionId: 'conn_sync',
    credentials: { token: 'test-token' },
    config: config as Record<string, unknown>,
    historyFrom: '2026-01-01T00:00:00.000Z',
    now: () => NOW,
    logger: { info() {}, warn() {}, error() {} },
  }
}

describe('large REST history and partial permissions', () => {
  it('continues past 10,000 records without losing the resource cursor or historical rows', async () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://example.invalid/api',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'products',
          entityType: 'product_or_service',
          path: '/products',
          idPath: 'id',
          createdAtPath: 'created',
          updatedAtPath: 'updated',
          pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
          responseRoot: 'rows',
          pageSize: 100,
        },
        { key: 'stores', entityType: 'location', path: '/stores', idPath: 'id', responseRoot: 'rows' },
      ],
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const total = 10_101
    const transport: RestTransport = async (request) => {
      const isProducts = request.url.pathname.endsWith('/products')
      const offset = Number(request.url.searchParams.get('offset') ?? '0')
      const size = Math.min(100, total - offset)
      const rows = isProducts
        ? Array.from({ length: Math.max(0, size) }, (_, index) => ({
            id: `p-${offset + index}`,
            created: '2026-05-01T09:00:00Z',
            updated: '2026-05-02T09:00:00Z',
          }))
        : [{ id: 'store-1' }]
      return { status: 200, headers: {}, body: { rows }, bytes: 10, durationMs: 1 }
    }
    const connector = createRestConnector({ config: parsed.value, transport })
    const ctx = context(parsed.value)
    let cursor: string | null = null
    let hasMore = true
    let batches = 0
    let firstCompleteAt = -1
    let warningSeen = false
    const ids = new Set<string>()
    while (hasMore && batches < 150) {
      const batch = await connector.runIncrementalSync(ctx, cursor)
      batches += 1
      cursor = batch.nextCursor
      hasMore = batch.hasMore
      if (batch.warnings?.includes('RESOURCE_SCAN_CONTINUING')) warningSeen = true
      for (const event of batch.events) {
        ids.add(`${event.providerEntityType}:${event.providerEntityId}`)
        if (event.providerEntityType === 'stores' && firstCompleteAt < 0) firstCompleteAt = ids.size
      }
    }
    expect(hasMore).toBe(false)
    expect(batches).toBeGreaterThan(100)
    expect(warningSeen).toBe(true)
    expect(firstCompleteAt).toBe(10_102)
    expect(ids.size).toBe(10_102)
  })

  it('keeps all authorized resources alive when one optional category returns 403', async () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://example.invalid/api',
      auth: { kind: 'bearer' },
      resources: [
        { key: 'private', entityType: 'product_or_service', path: '/private', idPath: 'id', onDenied: 'skip', responseRoot: 'rows' },
        { key: 'public', entityType: 'product_or_service', path: '/public', idPath: 'id', responseRoot: 'rows' },
      ],
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const transport: RestTransport = async (request) =>
      request.url.pathname.endsWith('/private')
        ? { status: 403, headers: {}, body: {}, bytes: 0, durationMs: 1 }
        : { status: 200, headers: {}, body: { rows: [{ id: 'allowed' }] }, bytes: 10, durationMs: 1 }
    const connector = createRestConnector({ config: parsed.value, transport })
    const batch = await connector.runIncrementalSync(context(parsed.value), null)
    expect(batch.events.map((row) => row.providerEntityId)).toEqual(['allowed'])
    expect(batch.unavailable).toEqual([{
      providerEntityType: 'private',
      canonicalType: 'product_or_service',
      reason: 'access_denied',
    }])
    expect(batch.warnings).toContain('RESOURCE_ACCESS_DENIED')
  })

  it('does not silently allow unknown skip policies', () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://example.invalid/api',
      auth: { kind: 'bearer' },
      resources: [{ key: 'private', entityType: 'product_or_service', path: '/private', idPath: 'id', onDenied: 'ignore' }],
    })
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.errors['resources.0.onDenied']).toBe('UNSUPPORTED')
  })
})
