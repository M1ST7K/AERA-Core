import {
  HEALTHIE_CAPABILITIES,
  HEALTHIE_ENDPOINTS,
  type HealthieTransport,
} from '@aera/connector-rest'
import type { ConnectorContext } from '@aera/connector-sdk'
import type { Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { createBuiltinConnectorRegistry } from './registry'

const connection: Connection = {
  id: 'conn-healthie',
  workspaceId: 'ws-1',
  kind: 'business',
  position: 1,
  providerKey: 'healthie',
  providerVersion: '1.0.0',
  displayName: 'Healthie',
  accountDescriptor: 'Healthie sandbox',
  category: 'healthcare',
  capabilities: HEALTHIE_CAPABILITIES,
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-10-31T00:00:00.000Z',
  config: { environment: 'sandbox', pageSize: 25 },
}

const context: ConnectorContext = {
  workspaceId: 'ws-1',
  connectionId: connection.id,
  credentials: { apiKey: 'server-api-key', authorizationShard: 'server-shard-secret' },
  config: connection.config ?? {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

function header(headers: Readonly<Record<string, string>>, name: string): string {
  const wanted = name.toLowerCase()
  return Object.entries(headers).find(([key]) => key.toLowerCase() === wanted)?.[1] ?? ''
}

describe('Healthie restart-safe registry', () => {
  it('reconstructs Healthie from non-secret config while preserving existing healthcare connectors', async () => {
    let seenUrl = ''
    let seenMethod = ''
    let seenAuthorization = ''
    let seenSource = ''
    let seenShard = ''
    const transport: HealthieTransport = async (request) => {
      seenUrl = request.url.toString()
      seenMethod = request.method ?? 'GET'
      seenAuthorization = header(request.headers, 'Authorization')
      seenSource = header(request.headers, 'AuthorizationSource')
      seenShard = header(request.headers, 'AuthorizationShard')
      return {
        status: 200,
        headers: {},
        body: {
          data: {
            organizationMembers: {
              nodes: [],
              page_info: { has_next_page: false, end_cursor: null },
            },
          },
        },
        bytes: 2,
        durationMs: 1,
      }
    }

    const registry = createBuiltinConnectorRegistry({ healthieTransport: transport })
    expect(registry.has('healthie')).toBe(true)
    expect(registry.has('semble')).toBe(true)
    expect(registry.has('opendental')).toBe(true)
    expect(registry.has('dental4web')).toBe(true)
    expect(registry.has('cliniko')).toBe(true)
    expect(registry.has('fhir-r4')).toBe(true)
    const connector = registry.resolve(connection)
    expect(connector?.key).toBe('healthie')
    await expect(connector!.testConnection(context)).resolves.toMatchObject({ ok: true })
    expect(seenUrl).toBe(HEALTHIE_ENDPOINTS.sandbox)
    expect(seenMethod).toBe('POST')
    expect(seenAuthorization).toBe('Basic server-api-key')
    expect(seenSource).toBe('API')
    expect(seenShard).toBe('server-shard-secret')
  })

  it('rejects invalid stored environment at reconstruction time', () => {
    const registry = createBuiltinConnectorRegistry()
    expect(() =>
      registry.resolve({
        ...connection,
        config: { environment: 'custom', pageSize: 25 },
      }),
    ).toThrow(/Healthie configuration is invalid/)
  })
})
