import { describe, expect, it } from 'vitest'
import {
  AI_USAGE_STATUSES,
  ASK_RESULT_REPLAY_HOURS,
  CANONICAL_MONTHLY_PLAN_AI_ACTIONS,
} from './ai'

describe('Ask AERA domain policy', () => {
  it('keeps the accepted usage lifecycle explicit', () => {
    expect(AI_USAGE_STATUSES).toEqual(['RESERVED', 'CONSUMED', 'RELEASED'])
  })

  it('keeps canonical monthly paid-plan seed allowances in one place', () => {
    expect(CANONICAL_MONTHLY_PLAN_AI_ACTIONS).toEqual({
      START: 2_000,
      BUSINESS: 10_000,
      PRO: 50_000,
    })
  })

  it('limits safe idempotent result replay to 24 hours', () => {
    expect(ASK_RESULT_REPLAY_HOURS).toBe(24)
  })
})
