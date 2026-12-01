import { describe, expect, it } from 'vitest'
import {
  isValueEventKind,
  projectSourceHealth,
  sourceDelayThresholdMs,
  sourceHealthModel,
  VALUE_EVENT_KINDS,
} from './monitoring'
import { defineCapabilities } from './capabilities'
import type { ConnectionHealth } from './workspace'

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

  it('reports a healthy connector that missed the freshness SLA as delayed', () => {
    const connection = {
      id: 'c4',
      displayName: 'Bookings',
      health: { status: 'healthy' as const, errorCount: 0 },
    }
    expect(projectSourceHealth(connection, { stale: true }).state).toBe('DELAYED')
    expect(projectSourceHealth(connection, { stale: false }).state).toBe('HEALTHY')
    expect(
      projectSourceHealth(
        { ...connection, health: { status: 'rate_limited', errorCount: 1 } },
        { stale: true },
      ).state,
    ).toBe('RATE_LIMITED')
  })
})

describe('source health model', () => {
  const now = new Date('2026-11-27T12:00:00.000Z')
  const polled = defineCapabilities({ polling: true, incrementalSync: true })
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString()
  const model = (health: ConnectionHealth) =>
    sourceHealthModel({ health, capabilities: polled }, now)

  it('calls a source delayed only after two missed scheduled syncs, never under an hour', () => {
    expect(sourceDelayThresholdMs(5 * 60_000)).toBe(60 * 60_000)
    expect(sourceDelayThresholdMs(30 * 60_000)).toBe(90 * 60_000)
    expect(model({ status: 'healthy', errorCount: 0, lastIncrementalSyncAt: ago(59) }).state).toBe(
      'ok',
    )
    expect(
      model({ status: 'healthy', errorCount: 0, lastIncrementalSyncAt: ago(61) }),
    ).toMatchObject({
      state: 'delayed',
      action: 'open_source',
      lastSuccessAt: ago(61),
    })
  })

  it('does not surface one retried transient error between successes', () => {
    expect(
      model({
        status: 'degraded',
        errorCount: 1,
        lastErrorCode: 'PROVIDER_UNAVAILABLE',
        lastIncrementalSyncAt: ago(1),
      }),
    ).toMatchObject({ state: 'ok', reason: null, action: null })
    // A partial scan with fresh data is a data-quality issue, not a broken connection.
    expect(
      model({
        status: 'degraded',
        errorCount: 1,
        lastErrorCode: 'RESOURCE_UNAVAILABLE',
        lastIncrementalSyncAt: ago(1),
      }).state,
    ).toBe('ok')
  })

  it('says AERA is retrying when data is late because of transient failures', () => {
    expect(
      model({
        status: 'degraded',
        errorCount: 4,
        lastErrorCode: 'PROVIDER_UNAVAILABLE',
        lastIncrementalSyncAt: ago(180),
      }),
    ).toMatchObject({ state: 'retrying', action: null })
    expect(
      model({ status: 'rate_limited', errorCount: 1, lastIncrementalSyncAt: ago(180) }).state,
    ).toBe('retrying')
  })

  it('asks to reconnect only for confirmed credential failures', () => {
    expect(
      model({ status: 'action_required', errorCount: 2, lastErrorCode: 'AUTH_INVALID' }),
    ).toMatchObject({
      state: 'needs_action',
      reason: 'credentials_invalid',
      action: 'reconnect',
    })
    expect(
      model({ status: 'action_required', errorCount: 2, lastErrorCode: 'AUTH_SCOPE_MISSING' }),
    ).toMatchObject({
      reason: 'access_denied',
      action: 'open_source',
    })
    expect(
      model({ status: 'action_required', errorCount: 1, lastErrorCode: 'MAPPING_REQUIRED' }).reason,
    ).toBe('mapping_required')
    expect(model({ status: 'disconnected', errorCount: 0 })).toMatchObject({
      reason: 'disconnected',
      action: 'reconnect',
    })
  })

  it('asks for access, not «interruptions», when a source reads but may not read a section', () => {
    // A payment source whose access lacks read rights on its only resource: fresh syncs, no data.
    expect(
      model({
        status: 'degraded',
        errorCount: 9,
        lastErrorCode: 'RESOURCE_ACCESS_DENIED',
        lastIncrementalSyncAt: ago(1),
      }),
    ).toMatchObject({ state: 'needs_action', reason: 'access_denied', action: 'open_source' })
    expect(
      projectSourceHealth({
        id: 'c',
        displayName: 'Payments source',
        health: {
          status: 'degraded',
          errorCount: 9,
          lastErrorCode: 'RESOURCE_ACCESS_DENIED',
          lastIncrementalSyncAt: ago(1),
        },
      }),
    ).toMatchObject({ reconnect: false, reason: 'access_denied' })
  })

  it('never calls an event-only source delayed', () => {
    expect(
      sourceHealthModel(
        {
          health: { status: 'healthy', errorCount: 0 },
          capabilities: defineCapabilities({ webhooks: true }),
        },
        now,
      ).state,
    ).toBe('ok')
  })
})

describe('reconnect flag', () => {
  it('is not raised for a missing scope, a delay or a rate limit', () => {
    const base = { id: 'c', displayName: 'Склад' }
    expect(
      projectSourceHealth({
        ...base,
        health: { status: 'action_required', errorCount: 2, lastErrorCode: 'AUTH_SCOPE_MISSING' },
      }),
    ).toMatchObject({ state: 'BROKEN', reconnect: false, reason: 'access_denied' })
    expect(
      projectSourceHealth(
        { ...base, health: { status: 'healthy', errorCount: 0 } },
        { stale: true },
      ).reconnect,
    ).toBe(false)
    expect(
      projectSourceHealth({ ...base, health: { status: 'rate_limited', errorCount: 1 } }).reconnect,
    ).toBe(false)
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
