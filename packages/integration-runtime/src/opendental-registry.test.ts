import {
  OPENDENTAL_API_ORIGIN,
  OPENDENTAL_CAPABILITIES,
  type OpenDentalTransport,
} from '@aera/connector-rest'
import type { ConnectorContext } from '@aera/connector-sdk'
import type { Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { createBuiltinConnectorRegistry } from './registry'

const connection: Connection = {
  id: 'conn-opendental',
  workspaceId: 'ws-1',
  kind: 'business',
  position: 1,
  providerKey: 'opendental',
  providerVersion: '1.0.0',
  displayName: 'Open Dental',
  accountDescriptor: 'Open Dental',
  category: 'healthcare',
  capabilities: OPENDENTAL_CAPABILITIES,
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-10-31T00:00:00.000Z',
  config: { pageSize: 50 },
}

const context: ConnectorContext = {
  workspaceId: 'ws-1',
  connectionId: connection.id,
  credentials: { developerKey: 'valid-developer', customerKey: 'valid-customer' },
  config: connection.config ?? {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

describe('Open Dental restart-safe registry', () => {
  it('reconstructs the named connector and preserves fixed host/dual-key auth', async () => {
    let seenOrigin = ''
    let seenAuthorization = ''
    const transport: OpenDentalTransport = async (request) => {
      seenOrigin = request.url.origin
      seenAuthorization = request.headers['Authorization'] ?? ''
      return {
        status: 200,
        headers: {},
        body: [],
        bytes: 2,
        durationMs: 1,
      }
    }

    const registry = createBuiltinConnectorRegistry({ openDentalTransport: transport })
    expect(registry.has('opendental')).toBe(true)
    expect(registry.has('cliniko')).toBe(true)
    expect(registry.has('dental4web')).toBe(true)
    const connector = registry.resolve(connection)
    expect(connector?.key).toBe('opendental')
    await expect(connector!.testConnection(context)).resolves.toMatchObject({ ok: true })
    expect(seenOrigin).toBe(OPENDENTAL_API_ORIGIN)
    expect(seenAuthorization).toBe('ODFHIR valid-developer/valid-customer')
  })

  it('rejects invalid stored config during reconstruction', () => {
    const registry = createBuiltinConnectorRegistry()
    expect(() =>
      registry.resolve({
        ...connection,
        config: { pageSize: 101 },
      }),
    ).toThrow(/Open Dental configuration is invalid/)
  })
})
