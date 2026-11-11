import { describe, expect, it } from 'vitest'
import { NO_CAPABILITIES } from './capabilities'
import { isConnectionDataStale, isEventOnlyConnection, lastDataAt } from './workspace'

const now = new Date('2026-11-11T12:00:00.000Z')
const pulled = { ...NO_CAPABILITIES, polling: true, incrementalSync: true }
const eventOnly = { ...NO_CAPABILITIES, polling: false, incrementalSync: false }

describe('connection freshness', () => {
  it('takes the later of sync and webhook time', () => {
    expect(
      lastDataAt({
        status: 'healthy',
        errorCount: 0,
        lastIncrementalSyncAt: '2026-11-10T08:00:00.000Z',
        lastWebhookAt: '2026-11-11T11:50:00.000Z',
      }),
    ).toBe('2026-11-11T11:50:00.000Z')
  })

  it('does not call a source stale while its webhooks are fresh', () => {
    const health = {
      status: 'healthy' as const,
      errorCount: 0,
      lastIncrementalSyncAt: '2026-11-10T08:00:00.000Z',
      lastWebhookAt: '2026-11-11T11:50:00.000Z',
    }
    expect(isConnectionDataStale({ capabilities: pulled, health }, now, 3600)).toBe(false)
  })

  it('never calls an event-only source stale: silence means no new events', () => {
    expect(isEventOnlyConnection({ capabilities: eventOnly })).toBe(true)
    const health = {
      status: 'healthy' as const,
      errorCount: 0,
      lastWebhookAt: '2026-11-01T00:00:00.000Z',
    }
    expect(isConnectionDataStale({ capabilities: eventOnly, health }, now, 3600)).toBe(false)
    expect(isConnectionDataStale({ capabilities: pulled, health }, now, 3600)).toBe(true)
  })
})
