import { describe, expect, it } from 'vitest'
import { projectedMonth, weightedPipeline } from './forecast'
import type { ResolvedOutcome } from './resolve'

const outcome = (
  state: ResolvedOutcome['state'],
  expectedValueBase: number | null,
  occurredAt = '2026-10-01T00:00:00.000Z',
): ResolvedOutcome =>
  ({
    cluster: {
      id: `oc_${state}`,
      occurredAt,
      paymentIds: [],
      members: [],
      leadIds: [],
      customerIds: [],
      sessionLinks: [],
      ambiguous: false,
    },
    state,
    stateConnectionId: null,
    expectedValueBase,
    expectedValueConnectionId: null,
    payments: [],
    refunds: [],
    attribution: undefined,
  }) as ResolvedOutcome

describe('weighted pipeline forecast', () => {
  it('weights open stages and never treats unknown values as zero', () => {
    const pipeline = weightedPipeline(
      [outcome('created', 1000), outcome('committed', 2000), outcome('qualified', null)],
      new Date('2026-10-20T00:00:00.000Z'),
    )
    expect(pipeline.weightedMinor).toBe(1000 * 0.2 + 2000 * 0.8)
    expect(pipeline.missingValueCount).toBe(1)
    expect(pipeline.staleOpenCount).toBeGreaterThan(0)
  })

  it('returns null when every open deal is unknown', () => {
    expect(
      weightedPipeline([outcome('committed', null)], new Date('2026-10-20T00:00:00.000Z'))
        .weightedMinor,
    ).toBeNull()
  })

  it('projects paid plus pipeline without substituting 0 for unknown paid', () => {
    expect(
      projectedMonth({
        paidMinor: 100,
        paidAvailable: true,
        pipeline: { weightedMinor: 50, dealCount: 1, missingValueCount: 0, staleOpenCount: 0 },
        hasOutcomeSource: true,
      }),
    ).toBe(150)
    expect(
      projectedMonth({
        paidMinor: null,
        paidAvailable: false,
        pipeline: { weightedMinor: null, dealCount: 1, missingValueCount: 1, staleOpenCount: 0 },
        hasOutcomeSource: true,
      }),
    ).toBeNull()
  })
})
