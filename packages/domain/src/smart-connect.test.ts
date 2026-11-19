import { describe, expect, it } from 'vitest'
import {
  canTransitionAttempt,
  canAnnotateRetryableAttempt,
  connectionLifecycle,
  effectiveAttemptState,
  initialAttemptState,
  type ConnectAttempt,
} from './index'

const health = (
  status: 'healthy' | 'degraded' | 'action_required' | 'disconnected',
  extra = {},
) => ({
  health: { status, errorCount: 0, ...extra },
})
const job = (state: string, finishedAt: string | null, startedAt = '2026-11-06T10:00:00.000Z') =>
  ({ state, startedAt, finishedAt }) as never

describe('Smart Connect attempt state machine', () => {
  it('starts in the waiting state of the planned action', () => {
    expect(initialAttemptState('connect')).toBe('WAITING_PROVIDER_AUTH')
    expect(initialAttemptState('install')).toBe('WAITING_PROVIDER_AUTH')
    expect(initialAttemptState('api_key')).toBe('WAITING_API_KEY')
    expect(initialAttemptState('request')).toBe('BLOCKED')
  })

  it('never leaves a terminal state, so a replayed callback cannot rewrite the outcome', () => {
    expect(canTransitionAttempt('WAITING_PROVIDER_AUTH', 'COMPLETED_AUTHORIZED')).toBe(true)
    expect(canTransitionAttempt('COMPLETED_AUTHORIZED', 'FAILED')).toBe(false)
    expect(canTransitionAttempt('CANCELLED', 'COMPLETED_AUTHORIZED')).toBe(false)
    expect(canTransitionAttempt('BLOCKED', 'COMPLETED_AUTHORIZED')).toBe(false)
    expect(canTransitionAttempt('BLOCKED', 'CANCELLED')).toBe(true)
  })

  it('allows a bounded retryable failure annotation without reopening terminal attempts', () => {
    expect(canTransitionAttempt('WAITING_PROVIDER_AUTH', 'WAITING_PROVIDER_AUTH')).toBe(false)
    expect(
      canAnnotateRetryableAttempt('WAITING_PROVIDER_AUTH', {
        state: 'WAITING_PROVIDER_AUTH',
        failureCode: 'SOURCE_AUTH_SCOPE_MISSING',
      }),
    ).toBe(true)
    expect(
      canAnnotateRetryableAttempt('WAITING_PROVIDER_AUTH', {
        state: 'WAITING_PROVIDER_AUTH',
        failureCode: 'source_token=SECRET',
      }),
    ).toBe(false)
    expect(
      canAnnotateRetryableAttempt('WAITING_PROVIDER_AUTH', {
        state: 'WAITING_PROVIDER_AUTH',
        failureCode: 'SOURCE_CONNECT_FAILED',
        connectionId: 'conn_foreign',
      }),
    ).toBe(false)
    expect(
      canAnnotateRetryableAttempt('COMPLETED_AUTHORIZED', {
        state: 'WAITING_PROVIDER_AUTH',
        failureCode: 'SOURCE_CONNECT_FAILED',
      }),
    ).toBe(false)
  })

  it('reports an overdue waiting attempt as expired', () => {
    const attempt = {
      state: 'WAITING_API_KEY',
      expiresAt: '2026-11-06T10:30:00.000Z',
    } as ConnectAttempt
    expect(effectiveAttemptState(attempt, new Date('2026-11-06T10:29:59.000Z'))).toBe(
      'WAITING_API_KEY',
    )
    expect(effectiveAttemptState(attempt, new Date('2026-11-06T10:30:00.000Z'))).toBe('EXPIRED')
    expect(
      effectiveAttemptState(
        { ...attempt, state: 'COMPLETED_AUTHORIZED' },
        new Date('2026-11-07T00:00:00.000Z'),
      ),
    ).toBe('COMPLETED_AUTHORIZED')
  })
})

describe('connection lifecycle', () => {
  it('separates authorization from loaded data', () => {
    expect(connectionLifecycle({ connection: health('healthy'), paused: false, jobs: [] })).toBe(
      'AUTHORIZED',
    )
    expect(
      connectionLifecycle({
        connection: health('healthy'),
        paused: false,
        jobs: [job('running', null)],
      }),
    ).toBe('INITIAL_SYNC_RUNNING')
    expect(
      connectionLifecycle({
        connection: health('healthy'),
        paused: false,
        jobs: [job('succeeded', '2026-11-06T10:05:00.000Z')],
      }),
    ).toBe('CONNECTED')
  })

  it('does not confuse scheduled retries with loading before any successful T-Business read', () => {
    expect(
      connectionLifecycle({
        connection: health('degraded', { errorCount: 14, lastErrorCode: 'PROVIDER_UNAVAILABLE' }),
        paused: false,
        jobs: [job('dead_lettered', '2026-11-19T18:10:00.000Z'), job('queued', null, '2026-11-19T18:17:00.000Z')],
      }),
    ).toBe('DEGRADED')
    expect(
      connectionLifecycle({
        connection: health('degraded', { lastErrorCode: 'PROVIDER_UNAVAILABLE' }),
        paused: false,
        jobs: [job('failed', '2026-11-19T18:10:00.000Z')],
      }),
    ).toBe('DEGRADED')
    expect(
      connectionLifecycle({
        connection: health('healthy'),
        paused: false,
        jobs: [job('queued', null)],
      }),
    ).toBe('INITIAL_SYNC_RUNNING')
  })

  it('does not call a source connected when its last sync failed or was partial', () => {
    const ok = job('succeeded', '2026-11-06T10:05:00.000Z')
    expect(
      connectionLifecycle({
        connection: health('healthy'),
        paused: false,
        jobs: [ok, job('failed', '2026-11-06T11:05:00.000Z')],
      }),
    ).toBe('DEGRADED')
    expect(
      connectionLifecycle({
        connection: health('healthy'),
        paused: false,
        jobs: [ok, job('partial', '2026-11-06T11:05:00.000Z')],
      }),
    ).toBe('PARTIAL_DATA')
  })

  it('puts pause and reconnect before data state', () => {
    expect(connectionLifecycle({ connection: health('healthy'), paused: true, jobs: [] })).toBe(
      'PAUSED',
    )
    expect(
      connectionLifecycle({ connection: health('action_required'), paused: false, jobs: [] }),
    ).toBe('ACTION_REQUIRED')
    expect(
      connectionLifecycle({ connection: health('disconnected'), paused: true, jobs: [] }),
    ).toBe('DISCONNECTED')
  })
})
