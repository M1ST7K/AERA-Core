import { describe, expect, it } from 'vitest'
import { boundedClientRiskPushBody } from './client-risk-scheduler'

describe('client risk push body', () => {
  it('keeps short text unchanged and bounds long UTF-8 payloads', () => {
    expect(boundedClientRiskPushBody('короткий текст')).toBe('короткий текст')

    const long = 'Просроченный счёт; '.repeat(500)
    const bounded = boundedClientRiskPushBody(long)
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(1024)
    expect(bounded.endsWith('…')).toBe(true)
  })

  it('does not split multibyte characters', () => {
    const bounded = boundedClientRiskPushBody('🙂'.repeat(600))
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(1024)
    expect(bounded).not.toContain('�')
  })
})
