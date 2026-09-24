import { describe, expect, it } from 'vitest'
import {
  AERA_SIGNATURE_HEADER,
  AERA_TIMESTAMP_HEADER,
  ConnectorError,
  REDACTED,
  decideRetry,
  rawDeduplicationKey,
  redactSecrets,
  signWebhookBody,
  stableStringify,
  verifyWebhookSignature,
} from './index'

describe('idempotency keys', () => {
  it('uses the provider event id when present', () => {
    const key = rawDeduplicationKey('c1', {
      providerEventId: 'e-1',
      providerEntityType: 'deal',
      providerEntityId: 'D1',
      eventType: 'updated',
      occurredAt: '2026-01-01T00:00:00Z',
      payload: {},
    })
    expect(key).toBe('c1:evt:e-1')
  })

  it('hashes deterministically and is scoped to the connection', () => {
    const event = {
      providerEntityType: 'deal',
      providerEntityId: 'D1',
      eventType: 'updated' as const,
      occurredAt: '2026-01-01T00:00:00Z',
      providerVersion: '7',
      payload: {},
    }
    expect(rawDeduplicationKey('c1', event)).toBe(rawDeduplicationKey('c1', { ...event }))
    expect(rawDeduplicationKey('c1', event)).not.toBe(rawDeduplicationKey('c2', event))
  })

  it('stable stringify ignores key order', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(
      stableStringify({ a: { c: 3, d: 2 }, b: 1 }),
    )
  })
})

describe('webhook signatures', () => {
  const secret = 'whsec_test'
  const body = '{"event_id":"1"}'
  const receivedAt = '2026-09-24T10:00:00.000Z'
  const ts = String(Date.parse(receivedAt) / 1000)

  it('accepts a valid signature', () => {
    expect(() =>
      verifyWebhookSignature(secret, {
        headers: {
          [AERA_SIGNATURE_HEADER]: signWebhookBody(secret, ts, body),
          [AERA_TIMESTAMP_HEADER]: ts,
        },
        body,
        receivedAt,
      }),
    ).not.toThrow()
  })

  it('rejects tampered bodies, wrong secrets, missing headers and replays', () => {
    const sig = signWebhookBody(secret, ts, body)
    const cases = [
      { headers: { [AERA_SIGNATURE_HEADER]: sig, [AERA_TIMESTAMP_HEADER]: ts }, body: body + ' ' },
      {
        headers: {
          [AERA_SIGNATURE_HEADER]: signWebhookBody('other', ts, body),
          [AERA_TIMESTAMP_HEADER]: ts,
        },
        body,
      },
      { headers: {}, body },
      {
        headers: {
          [AERA_SIGNATURE_HEADER]: sig,
          [AERA_TIMESTAMP_HEADER]: String(Number(ts) - 3600),
        },
        body,
      },
    ]
    for (const c of cases) {
      expect(() => verifyWebhookSignature(secret, { ...c, receivedAt })).toThrow(ConnectorError)
    }
  })
})

describe('retry policy', () => {
  it('retries transient errors with provider Retry-After respected', () => {
    const decision = decideRetry(
      new ConnectorError('RATE_LIMITED', 'x', { retryAfterSeconds: 30 }),
      1,
      5,
      {
        random: () => 0,
      },
    )
    expect(decision).toEqual({ action: 'retry', delayMs: 30_000 })
  })

  it('does not blindly retry auth or mapping errors', () => {
    expect(decideRetry(new ConnectorError('AUTH_EXPIRED', 'x'), 1, 5).action).toBe('fail')
    expect(decideRetry(new ConnectorError('MAPPING_INVALID', 'x'), 1, 5).action).toBe('fail')
  })

  it('dead-letters after the threshold', () => {
    expect(decideRetry(new ConnectorError('PROVIDER_UNAVAILABLE', 'x'), 5, 5).action).toBe(
      'dead_letter',
    )
  })
})

describe('redaction', () => {
  it('redacts nested secrets', () => {
    const out = redactSecrets({
      headers: { Authorization: 'Bearer abc' },
      nested: [{ api_key: 'k', ok: 1 }],
    })
    expect(out).toEqual({
      headers: { Authorization: REDACTED },
      nested: [{ api_key: REDACTED, ok: 1 }],
    })
  })
})
