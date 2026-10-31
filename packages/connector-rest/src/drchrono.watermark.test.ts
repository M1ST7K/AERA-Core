import type { ConnectorContext, RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { createDrChronoConnector } from './drchrono'
import { FakeDrChrono } from './drchrono.fake'

const context: ConnectorContext = {
  workspaceId: 'ws-drchrono-watermark',
  connectionId: 'conn-drchrono-watermark',
  credentials: { accessToken: 'valid-access', oauthLifecycle: 'access_only' },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

async function drain(
  connector: ReturnType<typeof createDrChronoConnector>,
  cursor: string,
): Promise<{ events: RawConnectorEvent[]; cursor: string }> {
  const events: RawConnectorEvent[] = []
  let next = cursor
  for (let guard = 0; guard < 100; guard += 1) {
    const batch = await connector.runIncrementalSync(context, next)
    events.push(...batch.events)
    next = batch.nextCursor
    if (!batch.hasMore) return { events, cursor: next }
  }
  throw new Error('DrChrono watermark test scan did not finish')
}

describe('DrChrono empty-scan watermark safety', () => {
  it('does not create a local-time gap after an empty initial appointment scan', async () => {
    const api = new FakeDrChrono()
    const connector = createDrChronoConnector({ config: { pageSize: 20 }, transport: api.transport })
    const initial = await connector.startInitialSync(context)
    const empty = await drain(connector, initial.cursor)
    expect(empty.events.filter((event) => event.providerEntityType === 'appointment')).toEqual([])

    api.add('appointments', {
      id: 77,
      patient: undefined,
      created_at: '2026-03-01T09:00:00.000Z',
      updated_at: '2026-03-01T09:00:00.000Z',
      status: 'Scheduled',
    })

    const lateVisible = await drain(connector, empty.cursor)
    expect(
      lateVisible.events
        .filter((event) => event.providerEntityType === 'appointment')
        .map((event) => event.providerEntityId),
    ).toEqual(['77'])

    const request = [...api.requests]
      .reverse()
      .find((candidate) => candidate.url.pathname === '/api/appointments')
    expect(request?.url.searchParams.get('since')).toBe('2025-01-01T00:00:00.000Z')
  })
})
