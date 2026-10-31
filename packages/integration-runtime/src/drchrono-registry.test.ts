import {
  DRCHRONO_CAPABILITIES,
  type DrChronoTransport,
} from '@aera/connector-rest'
import type { ConnectorContext } from '@aera/connector-sdk'
import type { Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { createBuiltinConnectorRegistry, oauthProviderSpec } from './registry'

const connection: Connection = {
  id: 'conn-drchrono',
  workspaceId: 'ws-1',
  kind: 'business',
  position: 1,
  providerKey: 'drchrono',
  providerVersion: '1.0.0',
  displayName: 'DrChrono',
  accountDescriptor: 'app.drchrono.com',
  category: 'healthcare',
  capabilities: DRCHRONO_CAPABILITIES,
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-10-31T00:00:00.000Z',
  config: { pageSize: 25 },
}

const context: ConnectorContext = {
  workspaceId: 'ws-1',
  connectionId: connection.id,
  credentials: { accessToken: 'server-access-token', oauthLifecycle: 'access_only' },
  config: connection.config ?? {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

function header(headers: Readonly<Record<string, string>>, name: string): string {
  const wanted = name.toLowerCase()
  return Object.entries(headers).find(([key]) => key.toLowerCase() === wanted)?.[1] ?? ''
}

describe('DrChrono restart-safe registry', () => {
  it('reconstructs DrChrono from non-secret config and keeps OAuth server-only', async () => {
    let seenUrl = ''
    let seenAuthorization = ''
    const transport: DrChronoTransport = async (request) => {
      seenUrl = request.url.toString()
      seenAuthorization = header(request.headers, 'Authorization')
      return {
        status: 200,
        headers: {},
        body: { data: [], next: null, previous: null },
        bytes: 2,
        durationMs: 1,
      }
    }
    const registry = createBuiltinConnectorRegistry({
      drchronoTransport: transport,
      oauthClients: {
        drchrono: {
          clientId: 'server-client-id',
          clientSecret: 'server-client-secret',
          redirectUri: 'https://aera.example/oauth/callback',
          tokenUrl: 'https://app.drchrono.com/o/token/',
          tokenRequest: 'form',
          clientAuth: 'body',
        },
      },
    })
    expect(registry.has('drchrono')).toBe(true)
    expect(registry.has('healthie')).toBe(true)
    expect(registry.has('semble')).toBe(true)
    expect(registry.has('opendental')).toBe(true)
    expect(registry.has('dental4web')).toBe(true)
    expect(registry.has('cliniko')).toBe(true)
    expect(registry.has('fhir-r4')).toBe(true)
    const connector = registry.resolve(connection)
    expect(connector?.key).toBe('drchrono')
    expect(connector?.authStrategy).toEqual({
      kind: 'oauth2',
      scopes: ['user:read', 'calendar:read', 'clinical:read', 'settings:read'],
    })
    await expect(connector!.testConnection(context)).resolves.toMatchObject({ ok: true })
    expect(new URL(seenUrl).origin).toBe('https://app.drchrono.com')
    expect(new URL(seenUrl).pathname).toBe('/api/doctors')
    expect(seenAuthorization).toBe('Bearer server-access-token')
  })

  it('registers the fixed DrChrono OAuth application contract', () => {
    expect(oauthProviderSpec('drchrono')).toEqual({
      prefix: 'DRCHRONO',
      authorizeUrl: 'https://app.drchrono.com/o/authorize/',
      tokenUrl: 'https://app.drchrono.com/o/token/',
      tokenRequest: 'form',
      clientAuth: 'body',
      scope: 'user:read calendar:read clinical:read settings:read',
      needsPortal: false,
    })
  })

  it('rejects invalid stored DrChrono configuration at reconstruction time', () => {
    const registry = createBuiltinConnectorRegistry()
    expect(() => registry.resolve({ ...connection, config: { pageSize: 500 } })).toThrow(
      /DrChrono configuration is invalid/,
    )
  })
})
