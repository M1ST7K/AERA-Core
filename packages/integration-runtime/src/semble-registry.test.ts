import {
  SEMBLE_CAPABILITIES,
  SEMBLE_ENDPOINTS,
  type SembleTransport,
} from '@aera/connector-rest'
import type { ConnectorContext } from '@aera/connector-sdk'
import type { Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { createBuiltinConnectorRegistry } from './registry'

const connection: Connection = {
  id: 'conn-semble',
  workspaceId: 'ws-1',
  kind: 'business',
  position: 1,
  providerKey: 'semble',
  providerVersion: '1.0.0',
  displayName: 'Semble',
  accountDescriptor: 'Semble sandbox',
  category: 'healthcare',
  capabilities: SEMBLE_CAPABILITIES,
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-10-31T00:00:00.000Z',
  config: { environment: 'sandbox', pageSize: 50 },
}

const context: ConnectorContext = {
  workspaceId: 'ws-1',
  connectionId: connection.id,
  credentials: { token: 'server-secret-token' },
  config: connection.config ?? {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

describe('Semble restart-safe registry', () => {
  it('reconstructs the named connector while preserving existing healthcare connectors', async () => {
    let seenUrl = ''
    let seenMethod = ''
    let seenToken = ''
    const transport: SembleTransport = async (request) => {
      seenUrl = request.url.toString()
      seenMethod = request.method ?? 'GET'
      seenToken = request.headers['x-token'] ?? ''
      return {
        status: 200,
        headers: {},
        body: {
          data: {
            practice: {
              id: 'practice-1',
              timezone: 'Europe/London',
              locations: [],
              appointmentTypes: [],
            },
          },
        },
        bytes: 2,
        durationMs: 1,
      }
    }

    const registry = createBuiltinConnectorRegistry({ sembleTransport: transport })
    expect(registry.has('semble')).toBe(true)
    expect(registry.has('opendental')).toBe(true)
    expect(registry.has('dental4web')).toBe(true)
    expect(registry.has('cliniko')).toBe(true)
    const connector = registry.resolve(connection)
    expect(connector?.key).toBe('semble')
    await expect(connector!.testConnection(context)).resolves.toMatchObject({ ok: true })
    expect(seenUrl).toBe(SEMBLE_ENDPOINTS.sandbox)
    expect(seenMethod).toBe('POST')
    expect(seenToken).toBe('server-secret-token')
  })

  it('rejects invalid stored environment at reconstruction time', () => {
    const registry = createBuiltinConnectorRegistry()
    expect(() =>
      registry.resolve({
        ...connection,
        config: { environment: 'custom', pageSize: 50 },
      }),
    ).toThrow(/Semble configuration is invalid/)
  })
})
