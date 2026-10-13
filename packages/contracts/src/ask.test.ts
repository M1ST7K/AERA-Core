import { describe, expect, it } from 'vitest'
import { ASK_RECOMMENDED_VIEWS, ASK_SUFFICIENCY, ASK_WARNING_CODES } from './ask'

describe('Ask AERA public contract', () => {
  it('keeps sufficiency explicit instead of hiding uncertainty in prose', () => {
    expect(ASK_SUFFICIENCY).toEqual(['sufficient', 'partial', 'insufficient'])
  })

  it('keeps warnings and navigation targets bounded', () => {
    expect(ASK_WARNING_CODES).toEqual([
      'INSUFFICIENT_EVIDENCE',
      'DEGRADED_DATA',
      'STALE_DATA',
      'CONFLICTING_EVIDENCE',
    ])
    expect(ASK_RECOMMENDED_VIEWS).toEqual([
      'dashboard',
      'funnel',
      'sources',
      'revenue',
      'marketing',
      'data-quality',
      'integrations',
      'investigations',
    ])
  })
})
