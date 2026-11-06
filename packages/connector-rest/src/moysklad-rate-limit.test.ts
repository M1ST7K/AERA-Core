import { describe, expect, it } from 'vitest'
import { httpStatusError } from './connector'

const throttled = (headers: Record<string, string>) =>
  httpStatusError({ status: 429, headers, body: null, bytes: 0, durationMs: 1 })

describe('MoySklad throttling / provider-specific Retry-After', () => {
  it('interprets X-Lognex-Retry-After as milliseconds, not seconds', () => {
    expect(throttled({ 'x-lognex-retry-after': '1500' }).retryAfterSeconds).toBe(2)
    expect(throttled({ 'x-lognex-retry-after': '61000' }).retryAfterSeconds).toBe(61)
    expect(throttled({
      'x-lognex-retry-after': '12000',
      'retry-after': '1',
    }).retryAfterSeconds).toBe(12)
  })

  it('supports ordinary Retry-After for all other providers', () => {
    expect(throttled({ 'retry-after': '7' }).retryAfterSeconds).toBe(7)
    expect(throttled({}).retryAfterSeconds).toBe(60)
    expect(throttled({ 'x-lognex-retry-after': '-2', 'retry-after': '8' }).retryAfterSeconds).toBe(8)
    expect(throttled({ 'x-lognex-retry-after': 'invalid' }).retryAfterSeconds).toBe(60)
  })

  it('clamps untrusted headers to a safe bounded retry window', () => {
    expect(throttled({ 'x-lognex-retry-after': '0' }).retryAfterSeconds).toBe(1)
    expect(throttled({ 'x-lognex-retry-after': '999999999' }).retryAfterSeconds).toBe(3600)
    expect(throttled({ 'retry-after': '0' }).retryAfterSeconds).toBe(1)
    expect(throttled({ 'retry-after': '99999999' }).retryAfterSeconds).toBe(3600)
  })

  it('preserves error status semantics for throttling', () => {
    const e = throttled({ 'x-lognex-retry-after': '1900' })
    expect(e.code).toBe('RATE_LIMITED')
    expect(e.retryable).toBe(true)
    expect(e.message).not.toContain('1900')
  })
})
