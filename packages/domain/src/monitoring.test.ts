import { describe, expect, it } from 'vitest'
import { projectSourceHealth } from './monitoring'

describe('source health projection', () => {
  it('maps stored connection statuses onto reconnect-oriented states', () => {
    expect(
      projectSourceHealth({
        id: 'c1',
        displayName: 'CRM',
        health: { status: 'healthy', errorCount: 0, lastApiSuccessAt: '2026-10-20T00:00:00.000Z' },
      }),
    ).toMatchObject({
      state: 'HEALTHY',
      lastSuccessAt: '2026-10-20T00:00:00.000Z',
      reconnect: false,
    })
    expect(
      projectSourceHealth({
        id: 'c2',
        displayName: 'CRM',
        health: { status: 'rate_limited', errorCount: 1 },
      }).state,
    ).toBe('RATE_LIMITED')
    expect(
      projectSourceHealth({
        id: 'c3',
        displayName: 'CRM',
        health: { status: 'action_required', errorCount: 1, lastErrorCode: 'oauth_expired' },
      }),
    ).toMatchObject({ state: 'AUTH_EXPIRED', reconnect: true })
  })
})
