import { describe, expect, it } from 'vitest'
import { isValueEventKind, projectSourceHealth, VALUE_EVENT_KINDS } from './monitoring'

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

describe('value event kinds', () => {
  it('covers server-side funnel events without client IP fields', () => {
    expect(VALUE_EVENT_KINDS).toEqual(
      expect.arrayContaining([
        'ASK_AERA',
        'CHECKOUT_STARTED',
        'PAYMENT_SUCCEEDED',
        'PAYMENT_FAILED',
        'CONNECTION_CREATED',
        'FIRST_VALID_SYNC',
      ]),
    )
    expect(isValueEventKind('PAYMENT_SUCCEEDED')).toBe(true)
    expect(isValueEventKind('VISIT')).toBe(false)
    expect(VALUE_EVENT_KINDS.join(',')).not.toMatch(/IP|LAT|LON/i)
  })
})
