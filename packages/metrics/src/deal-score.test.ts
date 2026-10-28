import { describe, expect, it } from 'vitest'
import { scoreDeal, scoreOpenDeals } from './deal-score'
import { forecastOpenCategories } from './forecast'
import type { ResolvedOutcome } from './resolve'

const NOW = new Date('2026-10-22T00:00:00.000Z')

const outcome = (
  id: string,
  state: ResolvedOutcome['state'],
  expectedValueBase: number | null,
  updatedAt = '2026-10-20T00:00:00.000Z',
  extra: Partial<ResolvedOutcome> = {},
): ResolvedOutcome =>
  ({
    cluster: {
      id,
      occurredAt: '2026-09-01T00:00:00.000Z',
      paymentIds: [],
      members: [
        {
          connectionId: 'conn_a',
          updatedAt,
          source: { providerEntityType: 'deal', providerEntityId: `ext_${id}` },
          attributes: { displayLabel: `Deal ${id}` },
        },
      ],
      leadIds: [],
      customerIds: [],
      sessionLinks: [],
      ambiguous: false,
    },
    state,
    stateConnectionId: 'conn_a',
    expectedValueBase,
    expectedValueConnectionId: null,
    payments: [],
    refunds: [],
    attribution: undefined,
    ...extra,
  }) as unknown as ResolvedOutcome

const input = { now: NOW, staleConnectionIds: new Set<string>() }

describe('deal score rules-v1', () => {
  it('explains every point and adds up to the score', () => {
    const score = scoreDeal(outcome('a', 'committed', 1000), input)!
    expect(score.factors).toEqual([
      { key: 'stage_commit', points: 25 },
      { key: 'value_known', points: 5 },
      { key: 'recent_change', points: 10 },
    ])
    expect(score).toMatchObject({
      score: 90,
      band: 'high',
      label: 'Deal a',
      externalId: 'ext_a',
      ageDays: 51,
    })
  })

  it('penalises missing value, long silence and a stale source; clamps at 0', () => {
    const score = scoreDeal(outcome('b', 'created', null, '2026-09-01T00:00:00.000Z'), {
      now: NOW,
      staleConnectionIds: new Set(['conn_a']),
    })!
    expect(score.factors.map((factor) => factor.key)).toEqual([
      'stage_pipeline',
      'value_missing',
      'long_stale',
      'source_stale',
    ])
    expect(score.score).toBe(0)
    expect(score.band).toBe('low')
  })

  it('rewards a partial payment and does not score closed deals', () => {
    const paid = outcome('c', 'qualified', 500, '2026-10-01T00:00:00.000Z', {
      payments: [{} as ResolvedOutcome['payments'][number]],
    })
    expect(scoreDeal(paid, input)!.factors.map((factor) => factor.key)).toEqual([
      'stage_best_case',
      'value_known',
      'stale',
      'partial_payment',
    ])
    expect(scoreDeal(outcome('d', 'completed', 500), input)).toBeNull()
    expect(scoreDeal(outcome('e', 'lost', 500), input)).toBeNull()
  })

  it('sorts best first with a stable id tie-break', () => {
    const ranked = scoreOpenDeals(
      [outcome('z', 'committed', 1), outcome('y', 'committed', 1), outcome('x', 'created', 1)],
      input,
    )
    expect(ranked.map((score) => score.outcomeId)).toEqual(['y', 'z', 'x'])
  })
})

describe('forecast open categories', () => {
  it('splits by stage and keeps all-unknown categories null, empty ones 0', () => {
    const categories = forecastOpenCategories([
      outcome('a', 'committed', 1000),
      outcome('b', 'committed', null),
      outcome('c', 'qualified', null),
      outcome('d', 'completed', 999),
    ])
    expect(categories).toEqual([
      { key: 'commit', count: 2, amountMinor: 1000, weightedMinor: 800, missingValueCount: 1 },
      { key: 'best_case', count: 1, amountMinor: null, weightedMinor: null, missingValueCount: 1 },
      { key: 'pipeline', count: 0, amountMinor: 0, weightedMinor: 0, missingValueCount: 0 },
    ])
  })
})
