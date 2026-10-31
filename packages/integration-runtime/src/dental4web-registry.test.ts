import {
  DENTAL4WEB_API_ORIGIN,
  DENTAL4WEB_CAPABILITIES,
  type Dental4WebTransport,
} from '@aera/connector-rest'
import type { ConnectorContext } from '@aera/connector-sdk'
import type { Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { createBuiltinConnectorRegistry } from './registry'

const connection: Connection = {
  id: 'conn-dental4web',
  workspaceId: 'ws-1',
  kind: 'business',
  position: 1,
  providerKey: 'dental4web',
  providerVersion: '1.0.0',
  displayName: 'Dental4Windows / Dental4Web',
  accountDescriptor: 'Sandbox',
  category: 'healthcare',
  capabilities: DENTAL4WEB_CAPABILITIES,
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-10-31T00:00:00.000Z',
  config: { orgId: 'Sandbox', pageSize: 50 },
}

const context: ConnectorContext = {
  workspaceId: 'ws-1',
  connectionId: connection.id,
  credentials: { apiKey: 'server-secret' },
  config: connection.config ?? {},
  historyFrom: '2026-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

describe('Dental4Web restart-safe registry', () => {
  it('reconstructs the named connector from stored non-secret config', async () => {
    let seenOrigin = ''
    let seenOrg = ''
    let seenKey = ''
    const transport: Dental4WebTransport = async (request) => {
      seenOrigin = request.url.origin
      seenOrg = request.headers['org-id'] ?? ''
      seenKey = request.headers['x-api-key'] ?? ''
      return {
        status: 200,
        headers: {},
        body: {
          status: 'success',
          message: 'ok',
          data: [],
          pagination: { page: 1, per_page: 1, total_rows: 0, total_pages: 1 },
        },
        bytes: 2,
        durationMs: 1,
      }
    }

    const registry = createBuiltinConnectorRegistry({ dental4webTransport: transport })
    expect(registry.has('dental4web')).toBe(true)
    const connector = registry.resolve(connection)
    expect(connector?.key).toBe('dental4web')
    await expect(connector!.testConnection(context)).resolves.toMatchObject({ ok: true })
    expect(seenOrigin).toBe(DENTAL4WEB_API_ORIGIN)
    expect(seenOrg).toBe('Sandbox')
    expect(seenKey).toBe('server-secret')
  })

  it('rejects invalid stored connector config at reconstruction time', () => {
    const registry = createBuiltinConnectorRegistry()
    expect(() =>
      registry.resolve({
        ...connection,
        config: { orgId: '', pageSize: 100 },
      }),
    ).toThrow(/Dental4Web configuration is invalid/)
  })
})
